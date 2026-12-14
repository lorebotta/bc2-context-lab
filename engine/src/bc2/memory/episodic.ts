import { createHash } from "node:crypto";
import { safeForContext } from "../security/memory-policy.js";
import { fail, opaque, type Membership } from "../security/scope-isolation.js";
import type { SqliteDatabase } from "../../storage/driver.js";
import type { ContextHost } from "../security/scope-isolation.js";

// Check individual writes before consuming lastInsertRowid or advancing
// the chain. SQLite may ignore a statement without aborting the transaction.
function requireInsertion<T extends { changes: number }>(result: T): T {
    if (result.changes !== 1) fail("INTEGRITY_ERROR");
    return result;
}

// Pending work is pinned to one complete source revision. Invalidate it in
// the same writer transaction, including claims currently awaiting selection.
function retireJobs(db: SqliteDatabase, s: Membership) {
    if ((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version < 5) return;
    db.prepare("DELETE FROM bc2_job WHERE scope_id=? AND session_id=?").run(s.scopeId, s.sessionId);
    if (db.prepare("SELECT 1 FROM bc2_job WHERE scope_id=? AND session_id=?").get(s.scopeId, s.sessionId))
        fail("INTEGRITY_ERROR");
}

function digest(data: Uint8Array | string) {
    return createHash("sha256").update(data).digest("hex");
}
type Source = Awaited<ReturnType<ContextHost["readSource"]>>;
export function verified(scope: Membership, originRef: string, item: Source) {
    if (!item) fail("SOURCE_GONE");
    const { scopeId, sessionId, seq, occurredAt, visibility, bytes } = item;
    if (
        scope.scopeId !== scopeId ||
        scope.sessionId !== sessionId ||
        item.originRef !== originRef ||
        visibility !== "indexable" ||
        !opaque(originRef)
    )
        fail("SCOPE_DENIED");
    if (
        !Number.isSafeInteger(seq) ||
        seq < 1 ||
        !Number.isSafeInteger(occurredAt) ||
        occurredAt < 0 ||
        !(bytes instanceof Uint8Array) ||
        !bytes.length
    )
        fail("INTEGRITY_ERROR");
    if (bytes.length > 65536) fail("BUDGET_EXCEEDED");
    const copy = Buffer.from(bytes);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(copy);
    if (text.includes("\0") || !safeForContext(text)) fail("SCOPE_DENIED");
    return { originRef, seq, occurredAt, bytes: copy, sha256: digest(copy) };
}
type Event = ReturnType<typeof verified>;
function* chunks(scope: Membership, event: Event) {
    const { bytes, originRef, seq, sha256 } = event;
    let start = 0;
    while (start < bytes.length) {
        let end = Math.min(start + 4096, bytes.length);
        while (end < bytes.length && (bytes[end] & 192) === 128) end--;
        const slice = bytes.subarray(start, end);
        const ref = digest(JSON.stringify([1, scope.scopeId, scope.sessionId, originRef, seq, sha256, start, end]));
        yield { ref, start, end, sha: digest(slice), text: slice.toString("utf8") };
        start = end;
    }
}
export function initialize(db: SqliteDatabase, scope: Membership) {
    db.exec("PRAGMA foreign_keys=ON;PRAGMA temp_store=MEMORY;PRAGMA busy_timeout=100;PRAGMA synchronous=FULL;");
    db.transaction(() => {
        db.exec(`
 CREATE TABLE bc2_session(scope_id TEXT NOT NULL,id TEXT NOT NULL,rev INTEGER NOT NULL DEFAULT 0,used INTEGER NOT NULL DEFAULT 0 CHECK(used BETWEEN 0 AND 16777216),PRIMARY KEY(scope_id,id)) STRICT;
 CREATE TABLE bc2_event(scope_id TEXT NOT NULL,session_id TEXT NOT NULL,origin_ref TEXT NOT NULL,
 seq INTEGER NOT NULL CHECK(seq>0),occurred_at INTEGER NOT NULL,recorded_at INTEGER NOT NULL,
 sha256 TEXT NOT NULL CHECK(length(sha256)=64),visibility TEXT NOT NULL CHECK(visibility='indexable'),
 PRIMARY KEY(scope_id,session_id,origin_ref), UNIQUE(scope_id,session_id,seq),
 FOREIGN KEY(scope_id,session_id) REFERENCES bc2_session(scope_id,id)) STRICT;
 CREATE TABLE bc2_audit(scope_id TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
 event_ref TEXT NOT NULL, prev_hash TEXT NOT NULL, entry_hash TEXT NOT NULL CHECK(length(entry_hash)=64),
 PRIMARY KEY(scope_id,session_id,seq), UNIQUE(scope_id,session_id,event_ref),
 FOREIGN KEY(scope_id,session_id,event_ref) REFERENCES bc2_event(scope_id,session_id,origin_ref)) STRICT;
 CREATE TABLE bc2_chunk(rowid INTEGER PRIMARY KEY,scope_id TEXT NOT NULL,session_id TEXT NOT NULL,id TEXT UNIQUE NOT NULL,origin_ref TEXT NOT NULL,
 byte_start INTEGER NOT NULL CHECK(byte_start>=0), byte_end INTEGER NOT NULL CHECK(byte_end>byte_start),
 sha256 TEXT NOT NULL CHECK(length(sha256)=64),
 FOREIGN KEY(scope_id,session_id,origin_ref) REFERENCES bc2_event(scope_id,session_id,origin_ref)) STRICT;
 CREATE INDEX bc2_origin ON bc2_chunk(scope_id,session_id,origin_ref);
 CREATE VIRTUAL TABLE bc2_fts USING fts5(search_text,tokenize='unicode61');
 PRAGMA user_version=1;`);
        requireInsertion(
            db.prepare("INSERT INTO bc2_session(scope_id,id) VALUES (?,?)").run(scope.scopeId, scope.sessionId),
        );
    });
}
export function revision(db: SqliteDatabase, s: Membership) {
    const row = db.prepare("SELECT rev FROM bc2_session WHERE scope_id=? AND id=?").get(s.scopeId, s.sessionId) as {
        rev: number;
    };
    if (!row || !Number.isSafeInteger(row.rev) || row.rev < 0) fail("INTEGRITY_ERROR");
    return row.rev;
}

function entryHash(
    scope: Membership,
    event: Omit<Event, "bytes">,
    revision: number,
    recordedAt: number,
    previous: string,
) {
    return digest(
        JSON.stringify([
            1,
            scope.scopeId,
            scope.sessionId,
            revision,
            "index",
            event.originRef,
            event.seq,
            event.occurredAt,
            recordedAt,
            event.sha256,
            previous,
        ]),
    );
}
export function append(db: SqliteDatabase, s: Membership, item: Event, expected: number) {
    const { scopeId: p, sessionId: id } = s;
    const { seq, originRef, occurredAt, sha256 } = item;
    return db.transaction(() => {
        const current = revision(db, s);
        assertPresentable(db, s, originRef);
        const prior = db
            .prepare("SELECT seq,occurred_at,sha256 FROM bc2_event WHERE scope_id=? AND session_id=? AND origin_ref=?")
            .get(p, id, originRef) as { seq: number; occurred_at: number; sha256: string } | undefined;
        if (prior) {
            if (prior.seq !== seq || prior.occurred_at !== occurredAt || prior.sha256 !== sha256)
                fail("INTEGRITY_ERROR");
            return { revision: current };
        }
        if (current !== expected) fail("STALE_REVISION");
        const { used } = db.prepare("SELECT used FROM bc2_session WHERE scope_id=? AND id=?").get(p, id) as {
            used: number;
        };
        if (
            (current >= 10000 &&
                (db.prepare("SELECT count(*) AS n FROM bc2_event").get() as { n: number }).n >= 10000) ||
            used + item.bytes.length > 16777216
        )
            fail("BUDGET_EXCEEDED");
        const { last } = db
            .prepare("SELECT coalesce(max(seq),0) AS last FROM bc2_event WHERE scope_id=? AND session_id=?")
            .get(p, id) as { last: number };
        if (seq <= last) fail("INTEGRITY_ERROR");
        const recordedAt = Date.now();
        requireInsertion(
            db
                .prepare("INSERT INTO bc2_event VALUES(?,?,?,?,?,?,?,'indexable')")
                .run(p, id, originRef, seq, occurredAt, recordedAt, sha256),
        );
        const insert = db.prepare(
            "INSERT INTO bc2_chunk(scope_id,session_id,id,origin_ref,byte_start,byte_end,sha256) VALUES(?,?,?,?,?,?,?)",
        );
        const fts = db.prepare("INSERT INTO bc2_fts(rowid,search_text) VALUES(?,?)");
        for (const chunk of chunks(s, item)) {
            const row = requireInsertion(insert.run(p, id, chunk.ref, originRef, chunk.start, chunk.end, chunk.sha));
            requireInsertion(fts.run(row.lastInsertRowid, chunk.text));
        }

        const prev = chainHead(db, s, current);
        requireInsertion(
            db
                .prepare("INSERT INTO bc2_audit VALUES(?,?,?,?,?,?)")
                .run(p, id, current + 1, originRef, prev, entryHash(s, item, current + 1, recordedAt, prev)),
        );
        if (
            db
                .prepare("UPDATE bc2_session SET rev=rev+1,used=used+? WHERE scope_id=? AND id=? AND rev=?")
                .run(item.bytes.length, p, id, current).changes !== 1
        )
            fail("STALE_REVISION");
        retireJobs(db, s);
        return { revision: current + 1 };
    });
}

interface Candidate {
    approximate?: { startByte: number; endByte: number };
    following?: Candidate;
    ref: string;
    originRef: string;
    startByte: number;
    endByte: number;
    sha256: string;
    eventHash: string;
    seq: number;
    occurredAt: number;
    indexed: string;
}
const columns = `c.id AS ref,c.origin_ref AS originRef,c.byte_start AS startByte,c.byte_end AS endByte,c.sha256,e.sha256 AS eventHash,e.seq,e.occurred_at AS occurredAt,bc2_fts.search_text AS indexed
 FROM bc2_fts JOIN bc2_chunk c ON bc2_fts.rowid=c.rowid
 JOIN bc2_event e ON e.scope_id=c.scope_id AND e.session_id=c.session_id AND e.origin_ref=c.origin_ref
 WHERE c.scope_id=? AND c.session_id=? AND e.visibility='indexable'`;
export function candidates(
    db: SqliteDatabase,
    s: Membership,
    filter: { ref: string } | { literal: string } | { substring: string },
) {
    const params = [s.scopeId, s.sessionId];
    if ("ref" in filter) {
        return db.prepare("SELECT " + columns + " AND c.id=? LIMIT 1").all(...params, filter.ref) as Candidate[];
    }
    if ("substring" in filter) {
        // Scan only the private FTS text first, avoiding an event lookup for every non-match.
        return db
            .prepare(
                "SELECT " +
                    columns +
                    " AND c.rowid IN (SELECT rowid FROM bc2_fts WHERE instr(search_text,?) > 0) ORDER BY c.id LIMIT 50",
            )
            .all(...params, filter.substring) as Candidate[];
    }
    return db
        .prepare("SELECT " + columns + " AND bc2_fts MATCH ? ORDER BY bm25(bc2_fts), c.id LIMIT 50")
        .all(...params, filter.literal) as Candidate[];
}

// Short-only sessions have no joins. Remember only that negative
// fact for the current authorized revision, never any text or hits.
const unsplit = new WeakMap<SqliteDatabase, { scope: Membership; rev: number }>();

// A query has at most 512 UTF-16 code units (<=1536 UTF-8 bytes).
// Each non-final chunk is at least 4093 bytes, so two chunks suffice.
// Keep fewer than needle.length bytes per side so an SQL match must
// actually cross the join. Search within the same authorized event only.
export function literalCandidates(db: SqliteDatabase, scope: Membership, query: string, ids?: string[]) {
    const direct = ids === undefined ? candidates(db, scope, { substring: query }) : ids.map((ref) => {
        const [row] = candidates(db, scope, { ref });
        if (!row || !row.indexed.includes(query)) fail("INTEGRITY_ERROR");
        return row;
    });
    const needle = Buffer.from(query);
    if (needle.length < 2 || direct.length >= 50) return direct;
    const rev = revision(db, scope);
    const previous = unsplit.get(db);
    if (previous?.scope === scope && previous.rev === rev) return direct;
    if (
        !db
            .prepare("SELECT 1 FROM bc2_chunk WHERE scope_id=? AND session_id=? AND byte_start>0 LIMIT 1")
            .get(scope.scopeId, scope.sessionId)
    ) {
        unsplit.set(db, { scope, rev });
        return direct;
    }
    const edge = needle.length - 1;
    const pairs = db
        .prepare(
            `SELECT a.id AS head,b.id AS tail
        FROM bc2_chunk b CROSS JOIN bc2_chunk a
        CROSS JOIN bc2_fts af CROSS JOIN bc2_fts bf
        WHERE b.scope_id=? AND b.session_id=? AND b.byte_start>0
        AND a.scope_id=b.scope_id AND a.session_id=b.session_id AND a.origin_ref=b.origin_ref
        AND a.byte_end=b.byte_start AND af.rowid=a.rowid AND bf.rowid=b.rowid
        AND instr(CAST(substr(CAST(af.search_text AS BLOB),?) ||
                       substr(CAST(bf.search_text AS BLOB),1,?) AS BLOB),?)>0
        ORDER BY a.id LIMIT ?`,
        )
        .all(scope.scopeId, scope.sessionId, -edge, edge, needle, 50 - direct.length) as {
        head: string;
        tail: string;
    }[];
    const known = new Set(direct.map((x) => x.ref));
    for (const { head, tail } of pairs) {
        if (known.has(head)) continue;
        const [left] = candidates(db, scope, { ref: head });
        const [right] = candidates(db, scope, { ref: tail });
        if (!left || !right || left.originRef !== right.originRef || left.endByte !== right.startByte)
            fail("INTEGRITY_ERROR");
        direct.push({ ...left, following: right });
    }
    return direct;
}
type ChunkReceipt = ReturnType<typeof verifyChunk>["receipt"];
type VerifiedHit = {
    startByte: number;
    receipt: ChunkReceipt & { approximate?: Candidate["approximate"]; boundary?: { startByte: number; endByte: number; sha256: string; next: ChunkReceipt } };
    indexed: string;
    dedup: string;
};
export function verifyHit(
    scope: Membership,
    event: Event,
    row: Candidate,
    revision: number,
    query: string,
): VerifiedHit {
    const { receipt } = verifyChunk(scope, event, row, revision);
    const following = row.following;
    if (!following) return {
        startByte: receipt.startByte,
        receipt: row.approximate ? { ...receipt, approximate: row.approximate } : receipt,
        indexed: row.indexed,
        dedup: receipt.sha256,
    };
    const { receipt: next } = verifyChunk(scope, event, following, revision);
    const join = receipt.endByte;
    const needle = Buffer.from(query);
    const pos = event.bytes.indexOf(needle, join - needle.length + 1);
    if (
        next.startByte !== join ||
        pos < receipt.startByte ||
        pos >= join ||
        pos + needle.length <= join ||
        pos + needle.length > next.endByte
    )
        fail("INTEGRITY_ERROR");
    const boundary = { startByte: pos, endByte: pos + needle.length, sha256: digest(needle), next };
    // Keep at most 2048 bytes on each side for reranking. Include the
    // complete literal and use only bytes verified against both receipts.
    const bytes = event.bytes;
    let lo = Math.max(receipt.startByte, join - 2048),
        hi = Math.min(next.endByte, join + 2048);
    while ((bytes[lo] & 192) === 128) lo++;
    while (hi < next.endByte && (bytes[hi] & 192) === 128) hi--;
    return {
        startByte: lo,
        receipt: { ...receipt, boundary },
        indexed: bytes.toString("utf8", lo, hi),
        dedup: receipt.sha256 + next.sha256,
    };
}

function checkRow(
    event: Event,
    row: Candidate,
    chunk: { ref: string; start: number; end: number; sha: string; text: string },
) {
    if (
        !row ||
        row.originRef !== event.originRef ||
        row.eventHash !== event.sha256 ||
        row.seq !== event.seq ||
        row.occurredAt !== event.occurredAt ||
        chunk.ref !== row.ref ||
        chunk.start !== row.startByte ||
        chunk.end !== row.endByte ||
        chunk.sha !== row.sha256 ||
        chunk.text !== row.indexed
    )
        fail("INTEGRITY_ERROR");
}

export function verifyChunk(scope: Membership, event: Event, row: Candidate, revision: number) {
    for (const c of chunks(scope, event)) {
        if (c.ref !== row.ref) continue;
        checkRow(event, row, c);
        return {
            receipt: { ref: c.ref, startByte: c.start, endByte: c.end, sha256: c.sha, revision },
            bytes: Uint8Array.from(event.bytes.subarray(c.start, c.end)),
        };
    }
    fail("INTEGRITY_ERROR");
}

// Reconstruct in sequence order at open, validating one event at a time.
// The chain detects damage, not an attacker able to rewrite all hashes.
export function checkHistory(db: SqliteDatabase, scope: Membership) {
    const rev = revision(db, scope);
    const [session, extra] = db.prepare("SELECT used FROM bc2_session LIMIT 2").all() as { used: number }[];
    if (extra || !session || rev > 20000) fail("INTEGRITY_ERROR");
    function count(table: "bc2_event" | "bc2_audit" | "bc2_chunk" | "bc2_fts") {
        return (db.prepare("SELECT count(*) AS n FROM " + table).get() as { n: number }).n;
    }

    const deletions = hasTombstones(db)
        ? (db
              .prepare(
                  "SELECT event_ref AS ref, seq, deleted_at AS at, prev_hash AS prev, entry_hash AS hash FROM bc2_tombstone WHERE scope_id=? AND session_id=? LIMIT 10001",
              )
              .all(scope.scopeId, scope.sessionId) as {
              ref: string;
              seq: number;
              at: number;
              prev: string;
              hash: string;
          }[])
        : [];
    const removed = new Map(deletions.map((row) => [row.ref, row.seq]));
    const steps = new Map(deletions.map((row) => [row.seq, row]));
    const events = count("bc2_event");
    if (
        events > 10000 ||
        events + deletions.length !== rev ||
        events !== count("bc2_audit") ||
        deletions.length > events
    )
        fail("INTEGRITY_ERROR");
    const eventAt = db.prepare(`SELECT a.event_ref AS originRef,a.entry_hash AS entryHash,a.prev_hash AS prevHash,
 e.seq,e.occurred_at AS occurredAt,e.recorded_at AS recordedAt,e.sha256
 FROM bc2_audit a JOIN bc2_event e ON e.scope_id=a.scope_id AND e.session_id=a.session_id AND e.origin_ref=a.event_ref
 WHERE a.scope_id=? AND a.session_id=? AND a.seq=? AND e.visibility='indexable'`);
    const parts = db.prepare(
        "SELECT CAST(bc2_fts.search_text AS BLOB) AS raw, " +
            columns +
            " AND c.origin_ref=? AND typeof(search_text)='text' AND length(CAST(search_text AS BLOB)) BETWEEN 1 AND 4096 ORDER BY byte_start LIMIT 18",
    );
    let prior = "",
        last = 0,
        used = 0,
        n = 0;
    const { scopeId, sessionId } = scope;
    for (let i = 1; i <= rev; i++) {
        const deletion = steps.get(i);
        if (deletion) {
            if (
                prior !== deletion.prev ||
                !Number.isSafeInteger(deletion.at) ||
                deletion.at < 0 ||
                deletionHash(scope, i, deletion.ref, deletion.at, prior) !== deletion.hash
            )
                fail("INTEGRITY_ERROR");
            prior = deletion.hash;
            continue;
        }
        const row = eventAt.get(scopeId, sessionId, i) as {
            originRef: string;
            seq: number;
            occurredAt: number;
            recordedAt: number;
            sha256: string;
            prevHash: string;
            entryHash: string;
        };
        if (
            !row ||
            row.seq <= last ||
            row.prevHash !== prior ||
            !Number.isSafeInteger(row.recordedAt) ||
            row.recordedAt < 0
        )
            fail("INTEGRITY_ERROR");
        const rows = parts.all(scopeId, sessionId, row.originRef) as (Candidate & { raw: Uint8Array })[];
        const removedAt = removed.get(row.originRef);
        if (removedAt !== undefined) {
            if (rows.length || removedAt <= i || entryHash(scope, row, i, row.recordedAt, prior) !== row.entryHash)
                fail("INTEGRITY_ERROR");
            prior = row.entryHash;
            last = row.seq;
            continue;
        }
        if (!rows.length || rows.length > 17) fail("INTEGRITY_ERROR");
        // SQLite TEXT decoding can replace invalid octets with U+FFFD. Verify the BLOB before decoding.
        const bytes = Buffer.concat(rows.map((c) => c.raw));
        used += bytes.length;
        if (used > session.used || used > 16777216) fail("INTEGRITY_ERROR");
        const item = verified(scope, row.originRef, { ...row, scopeId, sessionId, bytes, visibility: "indexable" });
        if (item.sha256 !== row.sha256 || entryHash(scope, item, i, row.recordedAt, prior) !== row.entryHash)
            fail("INTEGRITY_ERROR");
        let j = 0;
        for (const chunk of chunks(scope, item)) {
            const c = rows[j++];
            if (
                !c ||
                chunk.ref !== c.ref ||
                chunk.start !== c.startByte ||
                chunk.end !== c.endByte ||
                chunk.text !== c.indexed ||
                chunk.sha !== c.sha256
            )
                fail("INTEGRITY_ERROR");
        }
        if (j !== rows.length) fail("INTEGRITY_ERROR");
        prior = row.entryHash;
        last = row.seq;
        n += j;
    }
    if (n !== count("bc2_fts") || n !== count("bc2_chunk") || used !== session.used) fail("INTEGRITY_ERROR");
    db.exec("INSERT INTO bc2_fts(bc2_fts) VALUES('integrity-check')");
}

// The first confirmed purge adds the tombstone table in the same transaction.
// A v1 reader refuses a v2 database instead of treating deleted data as live.
export function addTombstones(db: SqliteDatabase) {
    db.exec(`CREATE TABLE bc2_tombstone(scope_id TEXT NOT NULL, session_id TEXT NOT NULL,
 seq INTEGER NOT NULL, event_ref TEXT NOT NULL, deleted_at INTEGER NOT NULL,
 prev_hash TEXT NOT NULL, entry_hash TEXT NOT NULL CHECK(length(entry_hash)=64),
 PRIMARY KEY(scope_id,session_id,seq), UNIQUE(scope_id,session_id,event_ref),
 FOREIGN KEY(scope_id,session_id,event_ref) REFERENCES bc2_event(scope_id,session_id,origin_ref)) STRICT;
 PRAGMA user_version=2;`);
}
function hasTombstones(db: SqliteDatabase) {
    return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version >= 2;
}
export function assertPresentable(db: SqliteDatabase, scope: Membership, ref: string) {
    if (
        hasTombstones(db) &&
        db
            .prepare("SELECT 1 FROM bc2_tombstone WHERE scope_id=? AND session_id=? AND event_ref=?")
            .get(scope.scopeId, scope.sessionId, ref)
    )
        fail("SOURCE_GONE");
}
function chainHead(db: SqliteDatabase, s: Membership, rev: number) {
    if (!rev) return "";
    const params = [s.scopeId, s.sessionId, rev];
    const find = (table: "bc2_audit" | "bc2_tombstone") =>
        db
            .prepare("SELECT entry_hash FROM " + table + " WHERE scope_id=? AND session_id=? AND seq=?")
            .get(...params) as { entry_hash: string } | undefined;
    const row = find("bc2_audit") ?? (hasTombstones(db) ? find("bc2_tombstone") : undefined);
    if (!row) fail("INTEGRITY_ERROR");
    return row.entry_hash;
}
function deletionHash(s: Membership, seq: number, ref: string, at: number, prev: string) {
    return digest(JSON.stringify([2, s.scopeId, s.sessionId, seq, "delete", ref, at, prev]));
}
export function preview(db: SqliteDatabase, scope: Membership, originRef: string) {
    const { n } = db
        .prepare("SELECT count(*) AS n FROM bc2_chunk WHERE scope_id=? AND session_id=? AND origin_ref=?")
        .get(scope.scopeId, scope.sessionId, originRef) as { n: number };
    if (!n) fail("SOURCE_GONE");
    return Object.freeze({ originRef, revision: revision(db, scope), chunks: n });
}
export function purge(db: SqliteDatabase, scope: Membership, token: ReturnType<typeof preview>) {
    return db.transaction(() => {
        const current = revision(db, scope);
        if (current !== token.revision) fail("STALE_REVISION");
        if (!hasTombstones(db)) addTombstones(db);
        const { scopeId, sessionId } = scope;
        const args = [scopeId, sessionId, token.originRef];
        const from = " FROM bc2_chunk WHERE scope_id=? AND session_id=? AND origin_ref=?";
        const { bytes } = db.prepare("SELECT sum(byte_end-byte_start) AS bytes" + from).get(...args) as {
            bytes: number;
        };
        if (!bytes || !token.chunks) fail("INTEGRITY_ERROR");
        // A withdrawal or transition can change every subsequent answer.
        // Drop the complete dependent catalog before removing a cited event.
        if ((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version >= 6) {
            const linked = db.prepare("SELECT 1 FROM bc2_claim WHERE scope_id=? AND session_id=? AND origin_ref=?");
            if (linked.get(...args)) {
                const removed = db.prepare("DELETE FROM bc2_claim_head WHERE scope_id=? AND session_id=?").run(scopeId, sessionId);
                if (removed.changes !== 1 || linked.get(...args)) fail("INTEGRITY_ERROR");
            }
        }
        // v4 has at most two summary levels. Drop all referencing T2
        // parents first, then their affected T1 leaves. The FK prevents
        // deleting the original if a live edge was missed.
        if ((db.prepare("PRAGMA user_version").get() as {user_version:number}).user_version >= 4) {
            const leaves = "SELECT parent_id FROM bc2_summary_child WHERE scope_id=? AND session_id=? AND child_chunk_id IN (SELECT id" + from + ")";
            const parents = "SELECT parent_id FROM bc2_summary_child WHERE scope_id=? AND session_id=? AND child_summary_id IN (" + leaves + ")";
            const remove = "DELETE FROM bc2_summary WHERE scope_id=? AND session_id=? AND id IN (";
            db.prepare(remove+parents+")").run(scopeId,sessionId,scopeId,sessionId,scopeId,sessionId,...args);
            db.prepare(remove+leaves+")").run(scopeId,sessionId,scopeId,sessionId,...args);
        }
        if (
            db.prepare("DELETE FROM bc2_fts WHERE rowid IN (SELECT rowid" + from + ")").run(...args).changes !==
            token.chunks
        )
            fail("INTEGRITY_ERROR");
        if (db.prepare("DELETE" + from).run(...args).changes !== token.chunks) fail("INTEGRITY_ERROR");
        // Remove obsolete postings as well as the content rows. Files, WAL
        // and backups can retain physical remnants beyond this transaction.
        db.exec("INSERT INTO bc2_fts(bc2_fts) VALUES('rebuild')");
        const at = Date.now(),
            prev = chainHead(db, scope, current);
        requireInsertion(
            db
                .prepare("INSERT INTO bc2_tombstone VALUES(?,?,?,?,?,?,?)")
                .run(
                    scopeId,
                    sessionId,
                    current + 1,
                    token.originRef,
                    at,
                    prev,
                    deletionHash(scope, current + 1, token.originRef, at, prev),
                ),
        );
        if (
            db
                .prepare("UPDATE bc2_session SET used=used-?,rev=rev+1 WHERE scope_id=? AND id=? AND rev=?")
                .run(bytes, scopeId, sessionId, current).changes !== 1
        )
            fail("STALE_REVISION");
        retireJobs(db, scope);
        return { revision: current + 1 };
    });
}

export function sourceChunks(db: SqliteDatabase, scope: Membership, originRef: string) {
    const rows = db
        .prepare("SELECT " + columns + " AND c.origin_ref=? ORDER BY byte_start LIMIT 18")
        .all(scope.scopeId, scope.sessionId, originRef) as Candidate[];
    if (!rows.length) fail("SOURCE_GONE");
    if (rows.length > 17) fail("INTEGRITY_ERROR");
    return rows;
}

// Recreate all chunks once from the trusted reread. This verifies continuity,
// the anchor, and the original event even when the last page spans a join.
export function verifySpan(
    scope: Membership,
    event: Event,
    rows: Candidate[],
    selected: { ref: string; startByte: number; endByte: number },
) {
    let count = 0,
        anchored = false;
    const { ref, startByte, endByte } = selected;
    for (const c of chunks(scope, event)) {
        const row = rows[count++];
        checkRow(event, row, c);
        if (c.ref === ref && c.start <= startByte && startByte < c.end) anchored = true;
    }
    if (!anchored || count !== rows.length) fail("INTEGRITY_ERROR");
    if (
        endByte > event.bytes.length ||
        (event.bytes[startByte] & 192) === 128 ||
        (endByte < event.bytes.length && (event.bytes[endByte] & 192) === 128)
    )
        fail("SCOPE_DENIED");
    return event.bytes.subarray(startByte, endByte);
}
