// Diagnostic of the selection query only. Replay both plans on the
// same private DB and write the chosen event once, after comparing results.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpus } from "node:os";
import { writeFileSync, readFileSync } from "node:fs";
import { openSqliteDatabase } from "../src/storage/driver.js";
import { initialize, append, verified, sourceChunks } from "../src/bc2/memory/episodic.js";
import { nextMissingSource, storeVectors } from "../src/bc2/retrieval/vector-index.js";
const scope = Object.freeze({ principalId: "p", scopeId: "s", sessionId: "u", version: 1 });
const model = { modelId: "fixture", revision: "one", preprocess: "raw", dimension: 2, minCosine: 0.1 };
const n = 2048;
const { db } = openSqliteDatabase(":memory:");
try {
    initialize(db, scope);
    for (let seq = 1; seq <= n; seq++) {
        const originRef = "m" + seq;
        append(
            db,
            scope,
            verified(scope, originRef, {
                ...scope,
                originRef,
                seq,
                occurredAt: seq,
                visibility: "indexable",
                bytes: Buffer.from("entry " + seq),
            }),
            seq - 1,
        );
    }
    let legacy = false;
    const original = db.prepare.bind(db);
    let sql = "";
    db.prepare = (query: string) => {
        if (!query.includes("AS position")) return original(query);
        assert.ok(query.includes("c NOT INDEXED"));
        sql = query;
        return original(legacy ? query.replace("c NOT INDEXED", "c") : query);
    };
    let position = 0;
    function pick(old: boolean) {
        legacy = old;
        const start = performance.now();
        const item = nextMissingSource(db, scope, model, position);
        return { ms: performance.now() - start, item };
    }
    const blocks = [];
    let scanMs = 0,
        seekMs = 0;
    const digest = createHash("sha256");
    for (let seq = 1; seq <= n; seq++) {
        const a = pick(seq % 2 === 0);
        const b = pick(seq % 2 !== 0);
        const [scan, seek] = seq % 2 === 0 ? [a, b] : [b, a];
        scanMs += scan.ms;
        seekMs += seek.ms;
        assert.deepEqual(scan.item, seek.item);
        const item = seek.item;
        assert.ok(item);
        assert.equal(item.originRef, "m" + seq);
        assert.ok(item.position > position);
        position = item.position;
        digest.update(item.originRef + "\n");
        storeVectors(db, scope, model, sourceChunks(db, scope, item.originRef), [Float32Array.of(1, 0)]);
        if (seq % 256 === 0) {
            blocks.push({ seq, scanMs, seekMs });
            scanMs = 0;
            seekMs = 0;
        }
    }
    assert.equal(pick(true).item, undefined);
    assert.equal(pick(false).item, undefined);
    const plan = (stmt: string) =>
        original("EXPLAIN QUERY PLAN " + stmt)
            .all("s", "u", 0, "key")
            .map((x) => (x as { detail: string }).detail);
    const report = {
        node: process.version,
        cpu: cpus()[0]?.model,
        source: createHash("sha256")
            .update(readFileSync("src/bc2/retrieval/vector-index.ts", "utf8").replaceAll("\r\n", "\n"))
            .digest("hex"),
        n,
        scan: plan(sql.replace("c NOT INDEXED", "c")),
        seek: plan(sql),
        digest: digest.digest("hex"),
        blocks,
    };
    writeFileSync("audit/backfill.json", JSON.stringify(report, null, 2) + "\n");
    console.log({
        scanMs: blocks.reduce((s, b) => s + b.scanMs, 0),
        seekMs: blocks.reduce((s, b) => s + b.seekMs, 0),
        digest: report.digest,
    });
} finally {
    db.close();
}
