import type { SqliteDatabase } from "../../storage/driver.ts";
import { fail, type Membership } from "../security/scope-isolation.ts";

interface Entry {
    origin: string;
    seq: number;
    hash: string;
    size: number | null;
}

// Read one extra active ID so an exhausted window cannot masquerade as a
// complete scan. A missing chunk without a tombstone must fail closed.
export function partition(db: SqliteDatabase, scope: Membership, maxEvents: number, maxReadBytes: number) {
    if (
        !Number.isSafeInteger(maxEvents) ||
        maxEvents < 1 ||
        maxEvents > 64 ||
        !Number.isSafeInteger(maxReadBytes) ||
        maxReadBytes < 1 ||
        maxReadBytes > 8388608
    )
        fail("BUDGET_EXCEEDED");
    const rows = db.readTransaction(() => {
        const version = db.prepare("PRAGMA user_version").get() as { user_version: number };
        const active =
            version.user_version < 2
                ? ""
                : " AND NOT EXISTS (SELECT 1 FROM bc2_tombstone t WHERE t.scope_id=e.scope_id AND t.session_id=e.session_id AND t.event_ref=e.origin_ref)";
        return db
            .prepare(
                `SELECT e.origin_ref AS origin, e.seq, e.sha256 AS hash,
            (SELECT max(c.byte_end) FROM bc2_chunk c WHERE c.scope_id=e.scope_id AND c.session_id=e.session_id AND c.origin_ref=e.origin_ref) AS size
            FROM bc2_event e WHERE e.scope_id=? AND e.session_id=?` +
                    active +
                    " ORDER BY e.seq LIMIT ?",
            )
            .all(scope.scopeId, scope.sessionId, maxEvents + 1) as Entry[];
    });
    let count = 0,
        readBytes = 0;
    for (const { size } of rows) {
        if (count === maxEvents) break;
        if (!size || size < 1 || size > 65536) fail("INTEGRITY_ERROR");
        if (readBytes + 2 * size > maxReadBytes) break;
        readBytes += 2 * size;
        count++;
    }
    const leaves: Entry[][] = [];
    let nodes = 0;
    // The strictly shrinking, disjoint half-open ranges are unique task
    // identities for this plan and revision. No user-supplied graph edges.
    function split(start: number, end: number, depth: number) {
        if (++nodes > 7 || depth > 2) fail("BUDGET_EXCEEDED");
        if (end - start <= 16) {
            leaves.push(rows.slice(start, end));
            return;
        }
        const mid = Math.floor((start + end) / 2);
        split(start, mid, depth + 1);
        split(mid, end, depth + 1);
    }
    if (count) split(0, count, 0);
    return { nodes, leaves, readBytes, count, rows };
}
