import { createHash } from "node:crypto";
import type { SqliteDatabase } from "../../storage/driver.ts";
import { fail, type Membership } from "../security/scope-isolation.ts";

export interface LiteralCache {
    readonly maxBytes: number;
    readonly ttlMs: number;
}

// One index handle owns the packed bytes. IDs are stored in SQLite's
// ascending hex order, so the first 50 distinct rows are the same prefix.
// NUL is excluded from sources and queries. Joins still go through SQLite.
function build(db: SqliteDatabase, s: Membership, cap: number) {
    const args = [s.scopeId, s.sessionId];
    const totals = db
        .prepare(
            "SELECT count(*) AS n,coalesce(sum(byte_end-byte_start),0) AS size FROM bc2_chunk WHERE scope_id=? AND session_id=?",
        )
        .get(...args) as { n: number; size: number };
    const { n, size } = totals;
    // At most 10000 events plus one additional chunk per 4093 bytes.
    if (!Number.isSafeInteger(n) || n < 0 || n > 15000 || !Number.isSafeInteger(size) || size < n || size > 16777216)
        fail("INTEGRITY_ERROR");
    const bytes = size + n * 37;
    if (!n || bytes > cap) return;
    const rows = db
        .prepare(
            `SELECT c.id,c.sha256,f.search_text AS text FROM bc2_chunk c
        JOIN bc2_fts f ON c.rowid=f.rowid WHERE c.scope_id=? AND c.session_id=? ORDER BY c.id LIMIT 15001`,
        )
        .all(...args) as { id: string; sha256: string; text: string }[];
    if (rows.length !== n) fail("INTEGRITY_ERROR");
    const data = Buffer.alloc(size + n),
        refs = Buffer.alloc(n * 32),
        ends = new Uint32Array(n);
    let at = 0;
    for (const [i, row] of rows.entries()) {
        if (!/^[a-f0-9]{64}$/.test(row.id) || typeof row.text !== "string" || !row.text || row.text.includes("\0"))
            fail("INTEGRITY_ERROR");
        const len = Buffer.byteLength(row.text);
        if (
            len > 4096 ||
            at + len >= data.length ||
            data.write(row.text, at, len) !== len ||
            createHash("sha256")
                .update(data.subarray(at, at + len))
                .digest("hex") !== row.sha256
        )
            fail("INTEGRITY_ERROR");
        refs.write(row.id, 32 * i, 32, "hex");
        at += len + 1;
        ends[i] = at;
    }
    if (at !== data.length) fail("INTEGRITY_ERROR");
    return { data, refs, ends, bytes };
}

export function literalCache(config: LiteralCache | undefined, scope: Membership) {
    if (config === undefined) return;
    if (!config) fail("SCOPE_DENIED");
    const { maxBytes, ttlMs } = config;
    if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 1 ||
        maxBytes > 16777216 ||
        !Number.isSafeInteger(ttlMs) ||
        ttlMs < 1 ||
        ttlMs > 60000
    )
        fail("SCOPE_DENIED");
    let stored: (NonNullable<ReturnType<typeof build>> & { revision: number; expires: number }) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hits = 0,
        builds = 0,
        fallbacks = 0;
    function clear() {
        clearTimeout(timer);
        timer = undefined;
        stored?.data.fill(0);
        stored?.refs.fill(0);
        stored?.ends.fill(0);
        stored = undefined;
    }
    function expire() {
        if (stored && performance.now() >= stored.expires) clear();
    }
    function lookup(db: SqliteDatabase, revision: number, query: string) {
        expire();
        if (stored && stored.revision !== revision) clear();
        if (stored) hits++;
        else {
            const packed = build(db, scope, maxBytes);
            if (!packed) {
                fallbacks++;
                return;
            }
            builds++;
            stored = { ...packed, revision, expires: performance.now() + ttlMs };
            timer = setTimeout(clear, ttlMs);
            timer.unref();
        }
        const { data, ends, refs } = stored;
        const needle = Buffer.from(query);
        const ids: string[] = [];
        let at = 0;
        while (ids.length < 50) {
            const pos = data.indexOf(needle, at);
            if (pos < 0) break;
            let lo = 0,
                hi = ends.length;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                if (ends[mid] <= pos) lo = mid + 1;
                else hi = mid;
            }
            ids.push(refs.toString("hex", lo * 32, lo * 32 + 32));
            at = ends[lo];
        }
        return ids;
    }
    function status() {
        expire();
        return { hits, builds, fallbacks, bytes: stored?.bytes ?? 0 };
    }
    return { lookup, clear, status };
}
