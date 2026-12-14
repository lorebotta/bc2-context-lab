import type { SqliteDatabase } from "../../storage/driver.js";
import { planQueries, type PlanRequest } from "../cognitive/query-planner.js";
import { revision, type verified } from "../memory/episodic.js";
import { hostPins, type packLimits } from "../retrieval/evidence-pack.js";
import { eventReader } from "../retrieval/source-page.js";
import { fail, type ContextHost, type Membership } from "../security/scope-isolation.js";
import { match } from "./evidence-verifier.js";
import { partition } from "./task-partition.js";

export type AggregateRequest = Omit<PlanRequest, "limit"> & { maxEvents: number; maxReadBytes: number };
type Evidence = { seq: number; ref: string; matches: (ReturnType<typeof match> | null)[] };

export async function aggregateEvents(
    db: SqliteDatabase,
    scope: Membership,
    rev: number,
    request: AggregateRequest,
    limits: ReturnType<typeof packLimits>,
    pins: ContextHost["pinnedRefs"],
    fetch: (origin: string) => Promise<ReturnType<typeof verified>>,
    guard: () => void,
    incomplete: () => void,
) {
    function current() {
        guard();
        if (hostPins(pins, scope, rev).length) fail("SCOPE_DENIED");
        guard();
        if (revision(db, scope) !== rev) fail("STALE_REVISION");
    }
    const { maxEvents, maxReadBytes } = request;
    const { steps } = planQueries(request);
    current();
    const { nodes, leaves, readBytes, count, rows } = partition(db, scope, maxEvents, maxReadBytes);
    const read = eventReader(db, scope, rev, fetch, current);
    const groups: Evidence[][] = [];
    for (const leaf of leaves) {
        const group: Evidence[] = [];
        for (const row of leaf) {
            current();
            const { event, support } = await read(row.origin, row.hash);
            if (event.seq !== row.seq || event.bytes.length !== row.size) fail("INTEGRITY_ERROR");
            const matches = steps.map(({ literal }) =>
                event.bytes.includes(literal) ? match(db, scope, rev, event, literal) : null,
            );
            group.push({ seq: event.seq, ref: support.ref, matches });
        }
        groups.push(group);
    }

    // Keep only whole events when shrinking the answer. Count only those
    // represented in the evidence. Never retry a search or a partition.
    function render(covered: number) {
        const counts = { perStep: steps.map(() => 0), any: 0, all: 0 };
        const parts = [];
        let left = covered;
        for (const group of groups) {
            if (!left) break;
            const events = group.slice(0, left);
            left -= events.length;
            for (const { matches } of events) {
                matches.forEach((hit, i) => {
                    if (hit) counts.perStep[i]++;
                });
                if (matches.some(Boolean)) counts.any++;
                if (matches.every(Boolean)) counts.all++;
            }
            parts.push({ events });
        }
        const reason =
            covered < count
                ? "output"
                : covered === rows.length
                  ? undefined
                  : covered === maxEvents
                    ? "events"
                    : "readBytes";
        return JSON.stringify({
            authority: "data",
            revision: rev,
            modelCalls: 0,
            nodes,
            readBytes,
            covered,
            status: reason ? "partial" : "exact",
            reason,
            nextSeq: rows[covered]?.seq,
            lines: steps.map((step) => step.lines),
            counts,
            leaves: parts,
        });
    }
    for (let covered = count; ; covered = Math.floor(covered / 2)) {
        current();
        const json = render(covered);
        const bytes = Buffer.byteLength(json);
        if (bytes <= limits.maxBytes) {
            const tokens = limits.meter(json);
            current();
            limits.recheck();
            if (tokens.upper <= limits.maxTokens) {
                // Recheck negative evidence as well. A changed non-match
                // could invalidate even an apparently exact zero.
                for (const leaf of leaves)
                    for (const row of leaf) {
                        current();
                        await read(row.origin, row.hash);
                    }
                limits.recheck();
                current();
                if (covered < rows.length) incomplete();
                return { json, bytes, tokens };
            }
        }
        if (!covered) fail("BUDGET_EXCEEDED");
    }
}
