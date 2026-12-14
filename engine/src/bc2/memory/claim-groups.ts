import type { SqliteDatabase } from "../../storage/driver.js";
import { candidates, revision, sourceChunks, verifySpan } from "./episodic.js";
import { bookmarkReceipt } from "../retrieval/source-page.js";
import { hostPins, type packLimits } from "../retrieval/evidence-pack.js";
import { fail, opaque, type ContextHost, type Membership } from "../security/scope-isolation.js";
import { safeForContext } from "../security/memory-policy.js";

import { snapshot, type Annotation, type Binding, type Entry, type Original } from "./semantic.js";
import { conflicts } from "./conflict-resolver.js";
import { historySnapshot, projectHistory, type Change, type Dates } from "./temporal-graph.js";

export interface LocalClaims {
    readonly version: string;
    // Complete append-only host ledger, bound to this scope and catalog version.
    history?(scope: Membership, revision: number): readonly Change[];
    // The host attests to one complete claim per event. No model or
    // request-supplied label can establish equivalence.
    describe(scope: Membership, event: Binding, revision: number): Annotation | null;
}
type Guard = () => void;

function render(scope: Membership, version: string, rev: number, inputs: Entry[]) {
    const groups: {
        claim: Annotation | null;
        members: Entry[];
        conflicts: number[];
    }[] = [];
    const byMeaning = new Map<string, number>();
    for (const entry of inputs) {
        const { claim } = entry;
        // Only the source digest may differ. Unknown dates remain separate,
        // even for byte-identical statements.
        const key = claim?.validity ? JSON.stringify({ ...claim, sha256: undefined }) : undefined;
        const previous = key && byMeaning.get(key);
        if (typeof previous === "number") {
            groups[previous].members.push(entry);
            continue;
        }
        if (key) byMeaning.set(key, groups.length);
        const edges: number[] = [];
        for (const [i, other] of groups.entries()) {
            if (!conflicts(other.claim, claim)) continue;
            other.conflicts.push(groups.length);
            edges.push(i);
        }
        groups.push({ claim, members: [entry], conflicts: edges });
    }
    const data = {
        authority: "data",
        revision: rev,
        version,
        groups: groups.map(({ claim, members, conflicts }) => ({
            status: !claim ? "unclassified" : conflicts.length ? "disputed" : "candidate",
            kind: claim?.kind,
            validity: claim?.validity,
            conflicts,
            text: members[0].event.bytes.toString("utf8"),
            supports: members.map(({ event, ref }) => ({
                seq: event.seq,
                occurredAt: event.occurredAt,
                ...bookmarkReceipt(scope, { ref, startByte: 0, endByte: event.bytes.length }, event.bytes, rev),
            })),
        })),
    };
    return data;
}

function encode(data: unknown) {
    if (!safeForContext(data)) fail("INTEGRITY_ERROR");
    return JSON.stringify(data).replace(/[<>&]/g, (c) => "\\u00" + c.charCodeAt(0).toString(16));
}

export function localClaims(config: LocalClaims | undefined, scope: Membership, readPins: ContextHost["pinnedRefs"]) {
    if (config === undefined) return;
    if (!config || !opaque(config.version) || typeof config.describe !== "function") fail("SCOPE_DENIED");
    const version = config.version;
    const describe = config.describe.bind(config);
    const history = config.history?.bind(config);
    type Read = (origin: string) => Promise<Original>;
    type Selection = { refs: readonly string[] } | Dates;
    async function collect<T>(
        db: SqliteDatabase,
        rev: number,
        selection: Selection,
        fetch: Read,
        guard: Guard,
        prepare: (entries: Entry[], changes: Change[] | undefined, checkPolicy: Guard) => T,
        recheckBudget?: Guard,
    ) {
        function current() {
            guard();
            if (revision(db, scope) !== rev) fail("STALE_REVISION");
        }
        function checkPolicy() {
            current();
            if (hostPins(readPins, scope, rev).length || config?.version !== version) fail("SCOPE_DENIED");
            current();
        }
        function annotate({ originRef, seq, occurredAt, sha256 }: Original) {
            current();
            try {
                return snapshot(describe(scope, Object.freeze({ originRef, seq, occurredAt, sha256 }), rev), sha256);
            } catch {
                fail("INTEGRITY_ERROR");
            } finally {
                current();
            }
        }
        checkPolicy();
        const origins = new Set<string>();
        function ledger() {
            if (!history) fail("SCOPE_DENIED");
            const rows = historySnapshot(history(scope, rev));
            checkPolicy();
            return rows;
        }
        let changes: Change[] | undefined;
        if ("refs" in selection) {
            const { refs } = selection;
            if (!Array.isArray(refs) || !refs.length || refs.length > 20) fail("BUDGET_EXCEEDED");
            const ids = new Set<string>();
            for (let i = 0; i < refs.length; i++) {
                const ref = Object.getOwnPropertyDescriptor(refs, i)?.value;
                if (typeof ref !== "string" || !/^[a-f0-9]{64}$/.test(ref) || ids.has(ref)) fail("SCOPE_DENIED");
                ids.add(ref);
            }
            for (const ref of ids) {
                const [row] = candidates(db, scope, { ref });
                if (!row) fail("SOURCE_GONE");
                origins.add(row.originRef);
            }
        } else {
            changes = ledger().filter((row) => row.recordedAt <= selection.knownAt);
            for (const row of changes) {
                // Refuse a dangling or purged record before fetching any originals.
                sourceChunks(db, scope, row.originRef);
                origins.add(row.originRef);
            }
        }
        async function read(origin: string) {
            const event = await fetch(origin);
            current();
            const rows = sourceChunks(db, scope, origin);
            const ref = rows[0]?.ref;
            if (!ref) fail("INTEGRITY_ERROR");
            verifySpan(scope, event, rows, {
                ref,
                startByte: 0,
                endByte: event.bytes.length,
            });
            return { event, ref };
        }
        const entries: Entry[] = [];
        let total = 0;
        for (const origin of origins) {
            const item = await read(origin);
            total += item.event.bytes.length;
            if (total > 131072) fail("BUDGET_EXCEEDED");
            entries.push({ ...item, claim: annotate(item.event) });
        }
        const result = prepare(entries, changes, checkPolicy);
        if (changes && "knownAt" in selection) {
            const after = ledger().filter((row) => row.recordedAt <= selection.knownAt);
            if (JSON.stringify(changes) !== JSON.stringify(after)) fail("INTEGRITY_ERROR");
        }
        // Host callbacks may alter a source. Finish metadata checks before
        // rereading any bytes, including those of a replaced assertion.
        for (const { event, claim } of entries) {
            if (JSON.stringify(annotate(event)) !== JSON.stringify(claim)) fail("INTEGRITY_ERROR");
        }
        checkPolicy();
        for (const { event } of entries) {
            const next = await read(event.originRef);
            if (next.event.sha256 !== event.sha256) fail("INTEGRITY_ERROR");
        }
        recheckBudget?.();
        checkPolicy();
        return result;
    }
    function renderView(
        db: SqliteDatabase,
        rev: number,
        selection: Selection,
        limits: ReturnType<typeof packLimits>,
        fetch: Read,
        guard: Guard,
    ) {
        if (limits.maxTokens > 65536) fail("BUDGET_EXCEEDED");
        return collect(db, rev, selection, fetch, guard, (entries, changes, checkPolicy) => {
            const json = encode(
                changes && "asOf" in selection
                    ? projectHistory(scope, version, rev, entries, changes, selection)
                    : render(
                          scope,
                          version,
                          rev,
                          entries.sort((a, b) => a.event.seq - b.event.seq),
                      ),
            );
            const bytes = Buffer.byteLength(json);
            if (bytes > limits.maxBytes) fail("BUDGET_EXCEEDED");
            checkPolicy();
            const tokens = limits.meter(json);
            checkPolicy();
            if (tokens.upper > limits.maxTokens) fail("BUDGET_EXCEEDED");
            limits.recheck();
            return { json, bytes, tokens };
        }, limits.recheck);
    }
    async function capture(db: SqliteDatabase, rev: number, fetch: Read, guard: Guard) {
        const dates = { asOf: 0, knownAt: Number.MAX_SAFE_INTEGER };
        return collect(db, rev, dates, fetch, guard, (entries, changes) => {
            if (!changes?.length) fail("INTEGRITY_ERROR");
            // Validate every edge, including those outside the current valid-time window.
            projectHistory(scope, version, rev, entries, changes, dates);
            return entries.map(({ claim }, i) => ({ change: changes[i], claim }));
        });
    }
    return { renderView, capture, version };
}
