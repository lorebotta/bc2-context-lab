import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { UnifiedStore } from "../src/storage/store.js";
import { openSqliteDatabase } from "../src/storage/driver.js";
import { egressUsageRows } from "../src/storage/egress-usage.js";

// Isolate the durable event group. Session / block persistence uses a
// separate writer and is deliberately outside this claim.
test("BC2 usage WAL never contains a prefix of a provisional fold group after child exit", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "bc2-fold-wal-"));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    const file = join(dir, "index.db");
    const flag = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    try {
        process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
        const store = UnifiedStore.open(file);
        try {
            store.egressUsageAppend("test", [{ type: "M", at: 1 }]);
        } finally {
            store.close();
        }
    } finally {
        if (flag === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = flag;
    }
    const script = `
        import { openSqliteDatabase } from "./src/storage/driver.ts";
        import { egressUsageAppend } from "./src/storage/egress-usage.ts";
        import { provisionalCacheFolds, setEgressUsageSink } from "./src/cache-ledger.ts";
        const {db}=openSqliteDatabase(process.argv[1]);
        db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
        const position=Number(process.argv[2]);
        const live={id:"test",metadata:{},state:{blocks:[]}};
        const draft={...live, metadata:{}};
        const batch=provisionalCacheFolds(draft);
        for(let i=1;i<=3;i++) batch.record([{blockId:"b"+i,createdAt:100+i,summary:"fold",compressedTokens:1000}],{V:5000,Vp:4000});
        setEgressUsageSink((id,events)=>{
            if(id!=="test" || events.length!==3) process.exit(90);
            const staged=events.map((event,i)=>({
                ...event, payload:{toJSON(){
                    if(position===i) process.exit(40+i);
                    return event.payload;
                }}
            }));
            if(egressUsageAppend(db,id,staged)!==3) process.exit(91);
            process.exit(43);
        });
        batch.publish(live);
        process.exit(92);
    `;
    const recovered: number[] = [];
    for (let stop = 0; stop <= 3; stop++) {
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
                file,
                String(stop),
            ],
            { encoding: "utf8", timeout: 15000 },
        );
        assert.equal(child.status, 40 + stop, child.stderr);
        assert.ok(existsSync(file + "-wal"));
        const { db } = openSqliteDatabase(file);
        try {
            assert.equal(Object.values(db.prepare("PRAGMA integrity_check").get() as Record<string, unknown>)[0], "ok");
            const rows = egressUsageRows(db, "test");
            assert.equal(rows[0].rowType, "M");
            assert.deepEqual(
                rows.map((row) => row.opSeq),
                stop === 3 ? [1, 2, 3, 4] : [1],
            );
            assert.deepEqual(
                rows.slice(1).map((row) => JSON.parse(row.payloadText).bid),
                stop === 3 ? ["b1", "b2", "b3"] : [],
            );
            recovered.push(rows.length - 1);
        } finally {
            db.close();
        }
    }
    t.diagnostic(JSON.stringify({ foldsAfterExit: recovered }));
});

test("BC2 recovers flow, blocks and fold usage together after a writer exits inside WAL", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "bc2-joint-wal-"));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
    const file = join(dir, "index.db");
    const script = `
        import { openSqliteDatabase } from "./src/storage/driver.ts";
        import { migrateSchema } from "./src/storage/schema.ts";
        import { buildEgressViewRows } from "./src/storage/egress-record.ts";
        import { diffEgressView, egressAppendTurn, egressStateRead } from "./src/storage/egress-state.ts";
        import { egressAppendFoldTurn } from "./src/storage/egress-fold.ts";
        import { foldCommitment } from "./src/storage/egress-usage.ts";
        const {db} = openSqliteDatabase(process.argv[1]);
        db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
        migrateSchema(db);
        const position = Number(process.argv[2]);
        const sid = "test";
        const messages = ["a","b"].map(id=>({id,role:"user",contentType:"text",text:id}));
        if (position === 0) {
            const base = buildEgressViewRows(messages.slice(0,1),"SYS");
            egressAppendTurn(db,sid,diffEgressView([],base,0),10,{baseSeq:0});
        }
        const prev = egressStateRead(db,sid);
        const ops = diffEgressView(prev,buildEgressViewRows(messages,"SYS"),2);
        if (prev.length !== 2 || ops.length !== 1) process.exit(90);
        const births = [1,2,3].map(i=>({
            type:"I",blockId:"b"+i,
            snapshot:{tier:1,startMsgid:"a",endMsgid:"a",startSeq:1,endSeq:1,
                supersedesBlockId:null,active:true,reaped:false,one:null,full:"{}",
                createdAt:100+i,compressedTokens:1000,summaryText:"fold"}
        }));
        const commitments = births.map(()=>foldCommitment("fold",{}));
        const events = births.map(({blockId,snapshot},i)=>({
            type:"F",at:snapshot.createdAt,
            payload:{bid:blockId,at:snapshot.createdAt,S:1000,sigma:1,toJSON(){
                if(position===i) process.exit(40+i);
                return {...this,toJSON:undefined};
            }}
        }));
        egressAppendFoldTurn(db,sid,ops,200,{baseSeq:2},{
            ops:births,kstateJson:"{}",usage:{sessionId:sid,baseSeq:2,blockSeq:0,events,commitments}
        });
        process.exit(43);
    `;
    const recovered: number[][] = [];
    for (let stop = 0; stop <= 3; stop++) {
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
                file,
                String(stop),
            ],
            { encoding: "utf8", timeout: 15000 },
        );
        assert.equal(child.status, 40 + stop, child.stderr);
        assert.ok(existsSync(file + "-wal"));
        const { db } = openSqliteDatabase(file);
        try {
            assert.equal(Object.values(db.prepare("PRAGMA integrity_check").get() as Record<string, unknown>)[0], "ok");
            const rows = ["egress_flow", "egress_state", "egress_block_flow", "egress_block_state", "egress_usage"].map(
                (table) =>
                    (
                        db.prepare("SELECT count(*) AS n FROM " + table + " WHERE session_id=?").get("test") as {
                            n: number;
                        }
                    ).n,
            );
            assert.deepEqual(rows, stop === 3 ? [3, 3, 3, 3, 3] : [2, 2, 0, 0, 0]);
            assert.deepEqual(
                egressUsageRows(db, "test").map((row) => JSON.parse(row.payloadText).bid),
                stop === 3 ? ["b1", "b2", "b3"] : [],
            );
            recovered.push(rows);
        } finally {
            db.close();
        }
    }
    t.diagnostic(JSON.stringify({ jointAfterExit: recovered }));
});
