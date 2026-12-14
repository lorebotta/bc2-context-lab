import { createHash } from "node:crypto";
import type { SqliteDatabase } from "../../storage/driver.js";
import { fail, opaque, type Membership } from "../security/scope-isolation.js";
import { addJobs } from "../compression/summary-jobs.js";
import { revision } from "./episodic.js";
import { snapshot, type Annotation } from "./semantic.js";
import { historySnapshot, type Change } from "./temporal-graph.js";

type Fact = { change: Change; claim: Annotation | null };
const schema = (db: SqliteDatabase) =>
    (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
const digest = (s: Membership, version: string, facts: Fact[]) =>
    createHash("sha256")
        .update(JSON.stringify(["bc2-claims-v1", s.scopeId, s.sessionId, version, facts]))
        .digest("hex");

export function addClaimArchive(db: SqliteDatabase) {
    if (schema(db) < 5) addJobs(db);
    db.exec(`
CREATE TABLE bc2_claim_head(
 scope_id TEXT NOT NULL, session_id TEXT NOT NULL, version TEXT NOT NULL CHECK(length(version) BETWEEN 1 AND 128),
 retained INTEGER NOT NULL CHECK(retained BETWEEN 1 AND 20), seal TEXT NOT NULL CHECK(length(seal)=64),
 PRIMARY KEY(scope_id,session_id), FOREIGN KEY(scope_id,session_id) REFERENCES bc2_session(scope_id,id)
) STRICT;
CREATE TABLE bc2_claim(
 scope_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 20),
 origin_ref TEXT NOT NULL, payload TEXT NOT NULL CHECK(length(CAST(payload AS BLOB)) BETWEEN 1 AND 2048),
 PRIMARY KEY(scope_id,session_id,ordinal), UNIQUE(scope_id,session_id,origin_ref),
 FOREIGN KEY(scope_id,session_id) REFERENCES bc2_claim_head(scope_id,session_id) ON DELETE CASCADE,
 FOREIGN KEY(scope_id,session_id,origin_ref) REFERENCES bc2_event(scope_id,session_id,origin_ref)
) STRICT;
PRAGMA user_version=6;`);
}

export function readClaimArchive(db: SqliteDatabase, s: Membership) {
    if (schema(db) < 6) return;
    const heads = db.prepare("SELECT * FROM bc2_claim_head LIMIT 2").all() as {
        scope_id: string;
        session_id: string;
        version: string;
        retained: number;
        seal: string;
    }[];
    const rows = db
        .prepare(
            `SELECT c.ordinal,c.origin_ref,c.payload,e.seq,e.sha256 FROM bc2_claim c
        JOIN bc2_event e USING(scope_id,session_id,origin_ref)
        WHERE c.scope_id=? AND c.session_id=? AND e.visibility='indexable'
        AND EXISTS(SELECT 1 FROM bc2_chunk b WHERE b.scope_id=c.scope_id AND b.session_id=c.session_id AND b.origin_ref=c.origin_ref)
        ORDER BY c.ordinal LIMIT 21`,
        )
        .all(s.scopeId, s.sessionId) as {
        ordinal: number;
        origin_ref: string;
        payload: string;
        seq: number;
        sha256: string;
    }[];
    if (!heads.length && !rows.length) return;
    const head = heads[0];
    if (
        heads.length !== 1 ||
        head.scope_id !== s.scopeId ||
        head.session_id !== s.sessionId ||
        !opaque(head.version) ||
        head.retained !== rows.length ||
        rows.length < 1 ||
        rows.length > 20
    )
        fail("INTEGRITY_ERROR");
    const parsed: Fact[] = rows.map((row) => JSON.parse(row.payload));
    const changes = historySnapshot(parsed.map((f) => f.change));
    let prior = 0;
    const facts = changes.map((change, i) => {
        const row = rows[i];
        const fact = { change, claim: snapshot(parsed[i].claim, change.sha256) };
        if (
            row.ordinal !== i + 1 ||
            row.origin_ref !== change.originRef ||
            JSON.stringify(fact) !== row.payload ||
            (change.action === "retract") !== (fact.claim === null)
        )
            fail("INTEGRITY_ERROR");
        if (row.seq <= prior || row.sha256 !== change.sha256) fail("INTEGRITY_ERROR");
        prior = row.seq;
        return fact;
    });
    if (digest(s, head.version, facts) !== head.seal) fail("INTEGRITY_ERROR");
    return { version: head.version, seal: head.seal, facts };
}

export function retainClaimArchive(
    db: SqliteDatabase,
    scope: Membership,
    rev: number,
    version: string,
    previous: string | null,
    facts: Fact[],
) {
    const { scopeId, sessionId } = scope;
    const seal = digest(scope, version, facts);
    return db.transaction(() => {
        if (revision(db, scope) !== rev) fail("STALE_REVISION");
        const saved = readClaimArchive(db, scope);
        if ((saved?.seal ?? null) !== previous) fail("STALE_REVISION");
        if (
            saved &&
            (saved.version !== version ||
                saved.facts.length > facts.length ||
                digest(scope, version, facts.slice(0, saved.facts.length)) !== saved.seal)
        )
            fail("INTEGRITY_ERROR");
        if (schema(db) < 6) addClaimArchive(db);
        const written = saved
            ? db
                  .prepare("UPDATE bc2_claim_head SET retained=?,seal=? WHERE scope_id=? AND session_id=? AND seal=?")
                  .run(facts.length, seal, scopeId, sessionId, previous)
            : db
                  .prepare("INSERT INTO bc2_claim_head VALUES(?,?,?,?,?)")
                  .run(scopeId, sessionId, version, facts.length, seal);
        if (written.changes !== 1) fail("INTEGRITY_ERROR");
        const add = db.prepare("INSERT INTO bc2_claim VALUES(?,?,?,?,?)");
        for (let i = saved?.facts.length ?? 0; i < facts.length; i++) {
            const row = facts[i];
            if (add.run(scopeId, sessionId, i + 1, row.change.originRef, JSON.stringify(row)).changes !== 1)
                fail("INTEGRITY_ERROR");
        }
        if (readClaimArchive(db, scope)?.seal !== seal) fail("INTEGRITY_ERROR");
        return { seal, retained: facts.length, revision: rev };
    });
}
