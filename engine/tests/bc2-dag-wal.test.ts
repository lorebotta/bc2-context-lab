import { summaryJobs, checkJobs } from "../src/bc2/compression/summary-jobs.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openSqliteDatabase } from "../src/storage/driver.js";
import {
    addSummaries,
    aggregate,
    checkSummaries,
    commitSummary,
    leaf,
    readSummary,
    summaryKey,
} from "../src/bc2/compression/summary-dag.js";
import { append, verified, checkHistory, initialize, preview, purge, revision } from "../src/bc2/memory/episodic.js";

const scope = { principalId: "p", scopeId: "a", sessionId: "s", version: 1 };
const meta = {
    modelId: "fixture",
    promptVersion: "p1",
    tokenizer: "bytes",
    createdAt: 100,
    inputTokens: 2048,
    outputTokens: 320,
};
function seeded(path: string) {
    const { db } = openSqliteDatabase(path);
    db.exec("PRAGMA journal_mode=WAL;");
    initialize(db, scope);
    for (let i = 1; i <= 4; i++) {
        const originRef = "m" + i;
        const item = verified(scope, originRef, {
            ...scope,
            originRef,
            seq: i,
            occurredAt: i,
            visibility: "indexable",
            bytes: Buffer.from("data".repeat(256)),
        });
        append(db, scope, item, i - 1);
    }
    return db;
}
test("M10 WAL recovery rolls back schema, node and partial edges, or recovers the complete node", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "bc2-summary-wal-"));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    const path = join(dir, "test.db");
    const db = seeded(path);
    const plan = leaf(db, scope, ["m1", "m2"]);
    const id = summaryKey(scope, plan, meta);
    db.close();
    const script = `
        import {openSqliteDatabase} from "./src/storage/driver.ts";
        import {commitSummary,leaf,summaryKey} from "./src/bc2/compression/summary-dag.ts";
        const {db}=openSqliteDatabase(process.argv[1]);
        db.exec("PRAGMA foreign_keys=ON;PRAGMA synchronous=FULL;PRAGMA journal_mode=WAL;");
        const scope=JSON.parse(process.argv[2]),meta=JSON.parse(process.argv[3]),stop=Number(process.argv[4]);
        const plan=leaf(db,scope,["m1","m2"]);
        let writes=0;
        const timed=new Proxy(db,{get(target,key){
            if(key!=="prepare")return Reflect.get(target,key,target);
            return sql=>{
                const stmt=target.prepare(sql);
                if(!sql.startsWith("INSERT INTO bc2_summary"))return stmt;
                return {...stmt,run(...args){
                    const res=stmt.run(...args);
                    if(++writes===stop) process.exit(40+stop);
                    return res;
                }};
            };
        }});
        const receipt={...meta,generation:1,sourceRevision:4,id:summaryKey(scope,plan,meta)};
        const raw=JSON.stringify(plan.edges.map(ref=>({kind:"fact",ref,startByte:0,endByte:4})));
        commitSummary(timed,scope,plan,receipt,raw);
        process.exit(writes===3?44:90);
    `;
    const recovered = [];
    for (const stop of [1, 2, 3, 4]) {
        const child = spawnSync(
            process.execPath,
            [
                "--import",
                "./audit/preload-local.mjs",
                "--import",
                "tsx",
                "--input-type=module",
                "-e",
                script,
                path,
                JSON.stringify(scope),
                JSON.stringify(meta),
                String(stop),
            ],
            { encoding: "utf8", timeout: 15000 },
        );
        assert.equal(child.status, 40 + stop, child.stderr);
        assert.ok(existsSync(path + "-wal"));
        const { db: next } = openSqliteDatabase(path);
        try {
            assert.equal(
                (next.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check,
                "ok",
            );
            assert.deepEqual(next.prepare("PRAGMA foreign_key_check").all(), []);
            assert.equal(revision(next, scope), 4);
            checkHistory(next, scope);
            const version = (next.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
            const node = readSummary(next, scope, id, 4);
            if (stop === 4) checkSummaries(next, scope);
            else
                assert.equal(
                    next.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'bc2_summary*'").get(),
                    undefined,
                );
            recovered.push([version, node?.entries.length ?? 0]);
        } finally {
            next.close();
        }
    }
    assert.deepEqual(recovered, [
        [1, 0],
        [1, 0],
        [1, 0],
        [4, 2],
    ]);
    t.diagnostic(JSON.stringify({ summaryAfterExit: recovered }));
});

test("M10 ignored edge and failed deletion roll back nodes and original availability together", () => {
    const db = seeded(":memory:");
    try {
        addSummaries(db);
        const first = leaf(db, scope, ["m1", "m2"]),
            second = leaf(db, scope, ["m3", "m4"]);
        const save = (plan: typeof first, sourceRevision = 4) => {
            const id = summaryKey(scope, plan, meta);
            const raw = JSON.stringify(
                plan.entries.map(({ ref }) => ({ kind: "fact", ref, startByte: 0, endByte: 4 })),
            );
            return commitSummary(db, scope, plan, { ...meta, id, generation: plan.generation, sourceRevision }, raw);
        };
        assert.throws(() => save(first, 3), /^Error: STALE_REVISION$/);
        db.exec(
            "CREATE TEMP TRIGGER omit BEFORE INSERT ON bc2_summary_child WHEN NEW.ordinal=1 BEGIN SELECT RAISE(IGNORE); END",
        );
        assert.throws(() => save(first), /^Error: INTEGRITY_ERROR$/);
        for (const table of ["bc2_summary", "bc2_summary_child"])
            assert.equal(db.prepare("SELECT 1 FROM " + table).get(), undefined);
        db.exec("DROP TRIGGER omit");
        const a = save(first),
            b = save(second);
        const c = save(aggregate(db, scope, [a.id, b.id], 4));
        db.exec("CREATE TEMP TRIGGER stop BEFORE INSERT ON bc2_tombstone BEGIN SELECT RAISE(ABORT,'injected'); END");
        assert.throws(() => purge(db, scope, preview(db, scope, "m2")));
        checkHistory(db, scope);
        checkSummaries(db, scope);
        assert.equal(revision(db, scope), 4);
        for (const { id } of [a, b, c]) assert.ok(readSummary(db, scope, id, 4));
        db.exec("DROP TRIGGER stop");
        purge(db, scope, preview(db, scope, "m2"));
        assert.equal(readSummary(db, scope, a.id, 5), undefined);
        assert.equal(readSummary(db, scope, c.id, 5), undefined);
        assert.ok(readSummary(db, scope, b.id, 5));
        checkHistory(db, scope);
        checkSummaries(db, scope);
    } finally {
        db.close();
    }
});

test("M10 durable lease and publication share crash-safe WAL state", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "bc2-job-wal-"));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    const path = join(dir, "test.db");
    const db = seeded(path);
    const request = { revision: 4, events: ["m1", "m2"] };
    const id = summaryKey(scope, leaf(db, scope, request.events), meta);
    summaryJobs(db, scope, meta).enqueue(id, request, meta.inputTokens, { tokens: 0, jobs: 0 });
    db.close();
    const script = `
 import {openSqliteDatabase} from "./src/storage/driver.ts";
 import {commitSummary,leaf,summaryKey} from "./src/bc2/compression/summary-dag.ts";
 import {summaryJobs} from "./src/bc2/compression/summary-jobs.ts";
 const {db}=openSqliteDatabase(process.argv[1]);
 db.exec("PRAGMA foreign_keys=ON;PRAGMA synchronous=FULL;PRAGMA journal_mode=WAL;");
 const scope=JSON.parse(process.argv[2]),meta=JSON.parse(process.argv[3]),stop=Number(process.argv[4]);
 Date.now=()=>Number(process.argv[5]);
 const jobs=summaryJobs(db,scope,meta);
 const lease=jobs.claim(4);
 if(!lease)process.exit(90);
 if(stop===1)process.exit(51);
 const plan=leaf(db,scope,lease.input.events);
 const receipt={...meta,generation:1,sourceRevision:4,id:summaryKey(scope,plan,meta)};
 const raw=JSON.stringify(plan.edges.map(ref=>({kind:"fact",ref,startByte:0,endByte:4})));
 db.transaction(()=>{
 lease.publish(()=>commitSummary(db,scope,plan,receipt,raw));
 if(stop===2)process.exit(52);
 });
 process.exit(53);`;
    const start = Date.now();
    const recovered = [];
    for (const stop of [1, 2, 3]) {
        const now = start + stop * 1001;
        const child = spawnSync(
            process.execPath,
            [
                "--import",
                "./audit/preload-local.mjs",
                "--import",
                "tsx",
                "--input-type=module",
                "-e",
                script,
                path,
                JSON.stringify(scope),
                JSON.stringify(meta),
                String(stop),
                String(now),
            ],
            { encoding: "utf8", timeout: 15000 },
        );
        assert.equal(child.status, 50 + stop, child.stderr);
        assert.ok(existsSync(path + "-wal"));
        const { db: next } = openSqliteDatabase(path);
        try {
            checkHistory(next, scope);
            checkSummaries(next, scope);
            checkJobs(next, scope);
            const job = summaryJobs(next, scope, meta).find(id);
            const node = readSummary(next, scope, id, 4);
            if (job) {
                assert.equal(job.lease_until, now + 1000);
                assert.equal(job.payload_json, '{"events":["m1","m2"]}');
            }
            recovered.push([job?.attempts ?? 0, node?.entries.length ?? 0]);
        } finally {
            next.close();
        }
    }
    assert.deepEqual(recovered, [
        [1, 0],
        [2, 0],
        [0, 2],
    ]);
    t.diagnostic(JSON.stringify({ jobsAfterExit: recovered }));
});

test("M10 lease fencing, ignored SQL and corrupted job metadata fail closed", (t) => {
    const db = seeded(":memory:");
    t.after(() => db.close());
    const jobs = summaryJobs(db, scope, meta);
    const events = ["m1", "m2"];
    const id = summaryKey(scope, leaf(db, scope, events), meta);
    const enqueue = () => jobs.enqueue(id, { revision: 4, events }, meta.inputTokens, { tokens: 0, jobs: 0 });
    enqueue();
    const a = jobs.claim(4)!;
    db.exec("UPDATE bc2_job SET lease_until=1");
    const b = jobs.claim(4)!;
    assert.throws(() => a.heartbeat(), /STALE_REVISION/);
    assert.throws(() => a.retire(false), /STALE_REVISION/);
    db.exec("CREATE TABLE probe(n INTEGER)");
    const publish = () => db.exec("INSERT INTO probe VALUES(1)");
    assert.throws(() => a.publish(publish), /STALE_REVISION/);
    assert.equal(db.prepare("SELECT n FROM probe").get(), undefined);
    b.heartbeat();
    db.exec("CREATE TEMP TRIGGER omit BEFORE DELETE ON bc2_job BEGIN SELECT RAISE(IGNORE); END");
    assert.throws(() => b.publish(publish), /STALE_REVISION/);
    assert.equal(db.prepare("SELECT n FROM probe").get(), undefined);
    assert.throws(() => purge(db, scope, preview(db, scope, "m1")), /INTEGRITY_ERROR/);
    assert.equal(revision(db, scope), 4);
    db.exec("DROP TRIGGER omit; UPDATE bc2_job SET lease_until=1");
    assert.ok(jobs.claim(4));
    db.exec("UPDATE bc2_job SET lease_until=1");
    assert.equal(jobs.claim(4), undefined);
    assert.equal(jobs.find(id), undefined);
    db.exec("CREATE TEMP TRIGGER dropjob BEFORE INSERT ON bc2_job BEGIN SELECT RAISE(IGNORE); END");
    assert.throws(enqueue, /INTEGRITY_ERROR/);
    db.exec("DROP TRIGGER dropjob");
    enqueue();
    db.exec("UPDATE bc2_job SET tokens=tokens+1");
    assert.throws(() => checkJobs(db, scope), /INTEGRITY_ERROR/);
    assert.throws(() => jobs.claim(4), /INTEGRITY_ERROR/);
});
