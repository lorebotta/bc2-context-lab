import { createHash, randomUUID } from "node:crypto";
import type { SqliteDatabase } from "../../storage/driver.js";
import { revision } from "../memory/episodic.js";
import { fail, opaque, type Membership } from "../security/scope-isolation.js";
import { addSummaries } from "./summary-dag.js";
import type { CompactRequest } from "./local-summaries.js";

const ttl = 1000;
const version = (db: SqliteDatabase) =>
    (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
type Job = {
    id: string;
    owner: string;
    expected_rev: number;
    tokens: number;
    payload_json: string;
    sha256: string;
    attempts: number;
    lease_until: number | null;
    lease: string | null;
    next_run_at: number;
};
const key = (scope: Membership) => [scope.scopeId, scope.sessionId];
const checksum = (scope: Membership, j: Pick<Job, "id" | "owner" | "expected_rev" | "tokens" | "payload_json">) =>
    digest(["compact-v1", ...key(scope), j.id, j.owner, j.expected_rev, j.tokens, j.payload_json]);

export function addJobs(db: SqliteDatabase) {
    if (version(db) < 4) addSummaries(db);
    db.exec(`
CREATE TABLE bc2_job(
 scope_id TEXT NOT NULL, session_id TEXT NOT NULL, id TEXT NOT NULL CHECK(length(id)=64),
 owner TEXT NOT NULL CHECK(length(owner)=64), expected_rev INTEGER NOT NULL CHECK(expected_rev>0),
 tokens INTEGER NOT NULL CHECK(tokens BETWEEN 1 AND 50000),
 payload_json TEXT NOT NULL CHECK(length(CAST(payload_json AS BLOB)) BETWEEN 1 AND 2048),
 sha256 TEXT NOT NULL CHECK(length(sha256)=64), created_at INTEGER NOT NULL CHECK(created_at>0),
 next_run_at INTEGER NOT NULL CHECK(next_run_at>0),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
 lease TEXT, lease_until INTEGER,
 CHECK((lease IS NULL AND lease_until IS NULL AND attempts<3) OR
       (lease IS NOT NULL AND length(lease)=36 AND lease_until IS NOT NULL AND lease_until>0 AND attempts>0)),
 PRIMARY KEY(scope_id,session_id,id),
 FOREIGN KEY(scope_id,session_id) REFERENCES bc2_session(scope_id,id)
) STRICT;
CREATE UNIQUE INDEX bc2_job_running ON bc2_job(scope_id,session_id) WHERE lease IS NOT NULL;
PRAGMA user_version=5;`);
}

function request(scope: Membership, j: Job, rev: number): CompactRequest {
    if (
        j.expected_rev !== rev ||
        checksum(scope, j) !== j.sha256 ||
        !/^[a-f0-9]{64}$/.test(j.id) ||
        !/^[a-f0-9]{64}$/.test(j.owner) ||
        !Number.isSafeInteger(j.next_run_at) ||
        (j.lease !== null && (!Number.isSafeInteger(j.lease_until) || !opaque(j.lease)))
    )
        fail("INTEGRITY_ERROR");
    const parsed = JSON.parse(j.payload_json);
    const kind = Object.hasOwn(parsed, "events") ? "events" : "children";
    const names = parsed[kind];
    if (
        !Array.isArray(names) ||
        !names.length ||
        names.length > 8 ||
        !names.every(opaque) ||
        JSON.stringify({ [kind]: names }) !== j.payload_json
    )
        fail("INTEGRITY_ERROR");
    return { ...parsed, revision: rev };
}

export function checkJobs(db: SqliteDatabase, scope: Membership) {
    const rev = revision(db, scope);
    const jobs = db.prepare("SELECT * FROM bc2_job LIMIT 33").all() as (Job & {
        scope_id: string;
        session_id: string;
    })[];
    if (jobs.length > 32 || jobs.reduce((sum, j) => sum + j.tokens, 0) > 50000) fail("INTEGRITY_ERROR");
    for (const j of jobs) {
        if (j.scope_id !== scope.scopeId || j.session_id !== scope.sessionId) fail("INTEGRITY_ERROR");
        request(scope, j, rev);
    }
}

export function summaryJobs(
    db: SqliteDatabase,
    scope: Membership,
    profile: { modelId: string; promptVersion: string; tokenizer: string },
) {
    const owner = digest([
        "worker-v1",
        ...key(scope),
        scope.principalId,
        scope.version,
        profile.modelId,
        profile.promptVersion,
        profile.tokenizer,
    ]);
    const session = key(scope);
    function find(id: string) {
        if (version(db) < 5) return;
        return db.prepare("SELECT * FROM bc2_job WHERE scope_id=? AND session_id=? AND id=?").get(...session, id) as
            Job | undefined;
    }
    function capacity(tokens: number, direct: { tokens: number; jobs: number }) {
        if (version(db) < 5) return;
        const usage = db
            .prepare(
                "SELECT count(*) AS n,coalesce(sum(tokens),0) AS total FROM bc2_job WHERE scope_id=? AND session_id=?",
            )
            .get(...session) as { n: number; total: number };
        if (usage.n + direct.jobs >= 32 || usage.total + direct.tokens + tokens > 50000) fail("BUDGET_EXCEEDED");
    }
    function enqueue(id: string, input: CompactRequest, tokens: number, direct: { tokens: number; jobs: number }) {
        return db.transaction(() => {
            if (revision(db, scope) !== input.revision) fail("STALE_REVISION");
            if (version(db) < 5) addJobs(db);
            const payload_json = JSON.stringify(
                "events" in input ? { events: input.events } : { children: input.children },
            );
            const sha = checksum(scope, { id, owner, expected_rev: input.revision, tokens, payload_json });
            const prior = find(id);
            if (prior) {
                if (prior.owner !== owner) fail("SCOPE_DENIED");
                if (prior.sha256 !== sha) fail("INTEGRITY_ERROR");
                return;
            }
            capacity(tokens, direct);
            const now = Date.now();
            if (
                db
                    .prepare(
                        `INSERT INTO bc2_job(scope_id,session_id,id,owner,expected_rev,tokens,payload_json,sha256,created_at,next_run_at)
 VALUES(?,?,?,?,?,?,?,?,?,?)`,
                    )
                    .run(...session, id, owner, input.revision, tokens, payload_json, sha, now, now).changes !== 1
            )
                fail("INTEGRITY_ERROR");
        });
    }
    function claim(rev: number) {
        if (version(db) < 5) return;
        return db.transaction(() => {
            if (revision(db, scope) !== rev) fail("STALE_REVISION");
            const now = Date.now();
            const expired = db
                .prepare("SELECT * FROM bc2_job WHERE scope_id=? AND session_id=? AND lease IS NOT NULL")
                .get(...session) as Job | undefined;
            if (expired) {
                if (expired.lease_until === null) fail("INTEGRITY_ERROR");
                if (expired.lease_until > now) return;
                const sql =
                    expired.attempts >= 3 ? "DELETE FROM bc2_job" : "UPDATE bc2_job SET lease=NULL,lease_until=NULL";
                if (
                    db.prepare(sql + " WHERE scope_id=? AND session_id=? AND lease=?").run(...session, expired.lease)
                        .changes !== 1
                )
                    fail("INTEGRITY_ERROR");
            }
            const j = db
                .prepare(
                    `SELECT * FROM bc2_job WHERE scope_id=? AND session_id=? AND owner=? AND lease IS NULL
 AND next_run_at<=? ORDER BY rowid LIMIT 1`,
                )
                .get(...session, owner, now) as Job | undefined;
            if (!j) return;
            const input = request(scope, j, rev);
            const attempts = j.attempts;
            const token = randomUUID();
            const args = [...session, j.id, owner, rev, token];
            const match =
                " WHERE scope_id=? AND session_id=? AND id=? AND owner=? AND expected_rev=? AND lease=? AND lease_until>?";
            if (
                db
                    .prepare(
                        `UPDATE bc2_job SET attempts=attempts+1,lease=?,lease_until=?
 WHERE scope_id=? AND session_id=? AND id=? AND lease IS NULL`,
                    )
                    .run(token, now + ttl, ...session, j.id).changes !== 1
            )
                fail("INTEGRITY_ERROR");
            function heartbeat() {
                const at = Date.now();
                if (db.prepare("UPDATE bc2_job SET lease_until=?" + match).run(at + ttl, ...args, at).changes !== 1)
                    fail("STALE_REVISION");
            }
            function retire(retry: boolean) {
                const at = Date.now();
                const result =
                    retry && attempts < 2
                        ? db
                              .prepare("UPDATE bc2_job SET lease=NULL,lease_until=NULL,next_run_at=?" + match)
                              .run(at + 100 * (1 + attempts), ...args, at)
                        : db.prepare("DELETE FROM bc2_job" + match).run(...args, at);
                if (result.changes !== 1) fail("STALE_REVISION");
            }
            function publish<T>(commit: () => T) {
                return db.transaction(() => {
                    const result = commit();
                    retire(false);
                    return result;
                });
            }
            return { id: j.id, tokens: j.tokens, input, heartbeat, retire, publish };
        });
    }
    return { find, enqueue, claim, capacity };
}
