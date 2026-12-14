import type { SqliteDatabase } from "../../storage/driver.js";
import type { Snapshot } from "../code-intelligence/repository-map.js";
import { hostPins, type packLimits } from "../retrieval/evidence-pack.js";
import { eventReader } from "../retrieval/source-page.js";
import { safeForContext } from "../security/memory-policy.js";
import { fail, opaque, type ContextHost, type Membership } from "../security/scope-isolation.js";
import { revision } from "./episodic.js";
import { record, type Original } from "./semantic.js";

type Checkout = Readonly<Snapshot & { worktreeId: string; branch: string | null }>;
type Item = Readonly<{ kind: "decision" | "constraint" | "task" | "todo"; originRef: string; sha256: string }>;
export interface ProjectHost {
    currentSnapshot(scope: Membership): Checkout;
    manifest(scope: Membership, revision: number): { snapshot: Checkout; items: readonly Item[] } | null;
}

function checkout(value: Checkout) {
    record(value, ["repoId", "commit", "overlayHash", "worktreeId", "branch"]);
    const { repoId, commit, overlayHash, worktreeId, branch } = value;
    if (
        !opaque(repoId) ||
        !opaque(worktreeId) ||
        typeof commit !== "string" ||
        !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(commit) ||
        typeof overlayHash !== "string" ||
        !/^[a-f0-9]{64}$/.test(overlayHash) ||
        (branch !== null &&
            (typeof branch !== "string" ||
                !branch.length ||
                branch.length > 256 ||
                /[\u0000-\u0020\u007f]/.test(branch) ||
                !safeForContext(branch)))
    )
        fail("SCOPE_DENIED");
    return { repoId, commit, overlayHash, worktreeId, branch };
}
function selection(rows: readonly Item[]) {
    if (!Array.isArray(rows)) fail("INTEGRITY_ERROR");
    if (!rows.length) fail("NO_MATCH");
    if (rows.length > 16) fail("BUDGET_EXCEEDED");
    const items: Item[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
        const row = Object.getOwnPropertyDescriptor(rows, i)?.value as Item;
        record(row, ["kind", "originRef", "sha256"]);
        const { kind, originRef, sha256 } = row;
        if (
            !["decision", "constraint", "task", "todo"].includes(kind) ||
            !opaque(originRef) ||
            seen.has(originRef) ||
            typeof sha256 !== "string" ||
            !/^[a-f0-9]{64}$/.test(sha256)
        )
            fail("INTEGRITY_ERROR");
        seen.add(originRef);
        items.push({ kind, originRef, sha256 });
    }
    return items;
}

// One host-selected, indivisible project view. The host resolves the
// approved set of sources for this checkout, never the request or text.
export function projectMemory(config: ProjectHost | undefined, scope: Membership, pins: ContextHost["pinnedRefs"]) {
    if (config === undefined) return;
    if (!config || typeof config.currentSnapshot !== "function" || typeof config.manifest !== "function")
        fail("SCOPE_DENIED");
    const live = config.currentSnapshot.bind(config),
        catalog = config.manifest.bind(config);
    return async function project(
        db: SqliteDatabase,
        rev: number,
        limits: ReturnType<typeof packLimits>,
        fetch: (origin: string) => Promise<Original>,
        guard: () => void,
    ) {
        function current() {
            guard();
            if (revision(db, scope) !== rev) fail("STALE_REVISION");
        }
        function approved() {
            current();
            if (hostPins(pins, scope, rev).length) fail("SCOPE_DENIED");
            current();
            const manifest = catalog(scope, rev);
            if (manifest === null) fail("SCOPE_DENIED");
            record(manifest, ["snapshot", "items"]);
            const snapshot = checkout(manifest.snapshot);
            const items = selection(manifest.items);
            current();
            if (JSON.stringify(checkout(live(scope))) !== JSON.stringify(snapshot)) fail("STALE_REVISION");
            current();
            return { snapshot, items };
        }
        const initial = approved();
        const key = JSON.stringify(initial);
        function recheck() {
            if (JSON.stringify(approved()) !== key) fail("STALE_REVISION");
        }
        // The serialized view cannot be shorter than its UTF-8 source texts.
        // Check metadata for the complete selection before any text access.
        const extent = db.prepare(`SELECT e.sha256, c.byte_end AS bytes
            FROM bc2_event e JOIN bc2_chunk c USING(scope_id,session_id,origin_ref)
            WHERE e.scope_id=? AND e.session_id=? AND e.origin_ref=? AND e.visibility='indexable'
            ORDER BY c.byte_end DESC LIMIT 1`);
        let minimum = 0;
        for (const item of initial.items) {
            const row = extent.get(scope.scopeId, scope.sessionId, item.originRef) as
                | { sha256: string; bytes: number }
                | undefined;
            if (!row) fail("SOURCE_GONE");
            if (row.sha256 !== item.sha256 || !Number.isSafeInteger(row.bytes) || row.bytes <= 0)
                fail("INTEGRITY_ERROR");
            minimum += row.bytes;
            if (minimum > limits.maxBytes) fail("BUDGET_EXCEEDED");
        }
        const read = eventReader(db, scope, rev, fetch, recheck);
        const entries = [];
        let total = 0;
        for (const { originRef, sha256, kind } of initial.items) {
            recheck();
            const { event, support } = await read(originRef, sha256);
            total += event.bytes.length;
            if (total > 65536) fail("BUDGET_EXCEEDED");
            entries.push({
                kind,
                text: event.bytes.toString("utf8"),
                support: { seq: event.seq, occurredAt: event.occurredAt, ...support },
            });
        }
        entries.sort((a, b) => a.support.seq - b.support.seq);
        const data = { authority: "data", revision: rev, snapshot: initial.snapshot, entries };
        if (!safeForContext(data)) fail("INTEGRITY_ERROR");
        const json = JSON.stringify(data).replace(/[<>&]/g, (c) => "\\u00" + c.charCodeAt(0).toString(16));
        const bytes = Buffer.byteLength(json);
        if (bytes > limits.maxBytes) fail("BUDGET_EXCEEDED");
        const tokens = limits.meter(json);
        if (tokens.upper > limits.maxTokens) fail("BUDGET_EXCEEDED");
        limits.recheck();
        for (const { originRef, sha256 } of initial.items) {
            recheck();
            await read(originRef, sha256);
        }
        limits.recheck();
        recheck();
        return { json, bytes, tokens };
    };
}
