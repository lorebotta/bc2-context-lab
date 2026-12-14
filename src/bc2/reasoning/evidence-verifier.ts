import type { SqliteDatabase } from "../../storage/driver.ts";
import type { planQueries } from "../cognitive/query-planner.ts";
import { literalCandidates, revision, sourceChunks, verifySpan, type verified } from "../memory/episodic.ts";
import { hostPins, type packLimits } from "../retrieval/evidence-pack.ts";
import { bookmarkReceipt } from "../retrieval/source-page.ts";
import { fail, type ContextHost, type Membership } from "../security/scope-isolation.ts";

type Original = ReturnType<typeof verified>;
type Match = ReturnType<typeof bookmarkReceipt> & { seq: number };

// Verify literal membership, not semantic entailment. Use one occurrence
// per event and step. Preserve the actual UTF-8 byte interval across joins.
export function match(db: SqliteDatabase, scope: Membership, rev: number, event: Original, literal: string): Match {
    const bytes = Buffer.from(literal);
    const startByte = event.bytes.indexOf(bytes);
    const rows = sourceChunks(db, scope, event.originRef);
    const anchor = rows.find((row) => row.startByte <= startByte && startByte < row.endByte);
    if (!anchor) fail("INTEGRITY_ERROR");
    const selection = { ref: anchor.ref, startByte, endByte: startByte + bytes.length };
    const span = verifySpan(scope, event, rows, selection);
    if (!span.equals(bytes)) fail("INTEGRITY_ERROR");
    return { seq: event.seq, ...bookmarkReceipt(scope, selection, span, rev) };
}

export async function plannedEvidence(
    db: SqliteDatabase,
    scope: Membership,
    rev: number,
    plan: ReturnType<typeof planQueries>,
    limits: ReturnType<typeof packLimits>,
    pins: ContextHost["pinnedRefs"],
    fetch: (origin: string) => Promise<Original>,
    guard: () => void,
    charge: () => void,
    incomplete: () => void,
) {
    function current() {
        guard();
        if (hostPins(pins, scope, rev).length) fail("SCOPE_DENIED");
        guard();
        if (revision(db, scope) !== rev) fail("STALE_REVISION");
    }
    const tasks = plan.steps.map((step) => {
        current();
        charge();
        const rows = db.readTransaction(() => literalCandidates(db, scope, step.literal));
        const distinct = new Set(rows.map((r) => r.originRef));
        // A step can never consume more than the global cap. Keep at most
        // 60 candidate IDs across the plan, irrespective of posting count.
        const origins = [...distinct].slice(0, plan.limit);
        const capped = rows.length >= 50 || distinct.size > plan.limit;
        return { ...step, origins, capped, matches: [] as Match[] };
    });
    if (!tasks.some((task) => task.origins.length)) fail("NO_MATCH");
    const sources = new Map<string, Original>();
    let left = plan.limit;
    // Round-robin allocation keeps one long list from filling the entire view.
    for (let depth = 0; depth < plan.limit && left > 0; depth++) {
        let added = false;
        for (const task of tasks) {
            const origin = task.origins[depth];
            if (!origin || !left) continue;
            current();
            const event = sources.get(origin) ?? (await fetch(origin));
            current();
            sources.set(origin, event);
            task.matches.push(match(db, scope, rev, event, task.literal));
            left--;
            added = true;
        }
        if (!added) break;
    }
    const steps = tasks.map(({ lines, intent, origins, matches, capped }) => {
        const status = !origins.length
            ? "missing"
            : capped || matches.length < origins.length
              ? "truncated"
              : "matched";
        if (status !== "matched") incomplete();
        return { lines, intent, status, matches };
    });
    const json = JSON.stringify({ authority: "data", revision: rev, modelCalls: 0, steps });
    const bytes = Buffer.byteLength(json);
    if (bytes > limits.maxBytes) fail("BUDGET_EXCEEDED");
    current();
    const tokens = limits.meter(json);
    if (tokens.upper > limits.maxTokens) fail("BUDGET_EXCEEDED");
    current();
    limits.recheck();
    for (const [origin, prior] of sources) {
        current();
        const actual = await fetch(origin);
        current();
        if (actual.seq !== prior.seq || actual.occurredAt !== prior.occurredAt || actual.sha256 !== prior.sha256)
            fail("INTEGRITY_ERROR");
    }
    limits.recheck();
    current();
    return { json, bytes, tokens };
}
