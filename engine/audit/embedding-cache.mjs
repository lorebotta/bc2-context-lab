// Synthetic independent embeddings. Compare fresh handles and identical
// authorized receipts. Latencies include local SQLite and source checks.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { openContextIndex } from "../dist/index.js";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const ok = (result) => {
    assert.equal(result.ok, true, result.code);
    return result.value;
};
async function trial(enabled, unique, lag) {
    let calls = 0,
        reads = 0;
    const index = openContextIndex({
        authorize: () => ({ principalId: "p", scopeId: "a", sessionId: "s", version: 1 }),
        localEmbeddingCache: enabled ? { maxBytes: 65536, ttlMs: 30000 } : undefined,
        localEmbedding: {
            modelId: "fixture",
            revision: "r1",
            preprocess: "raw",
            dimension: 64,
            minCosine: 0.99,
            async embed(texts) {
                calls++;
                if (lag) await delay(lag);
                return texts.map((text) => {
                    const vector = new Float32Array(64);
                    const i = Number(text.split(" ")[1]);
                    vector[i % 8] = 1;
                    return vector;
                });
            },
        },
        localConsolidation: "exact",
        async readSource(s, originRef) {
            reads++;
            const seq = Number(originRef.slice(1));
            return {
                ...s,
                originRef,
                seq,
                occurredAt: seq,
                visibility: "indexable",
                bytes: Buffer.from("source " + (unique ? seq : seq % 8)),
            };
        },
    });
    try {
        for (let i = 1; i <= 32; i++) ok(await index.ingest({ originRef: "m" + i }));
        assert.equal(calls, 0);
        const start = performance.now();
        for (let i = 1; i <= 32; i++) ok(await index.vectorize({ originRef: "m" + i }));
        const ingestMs = performance.now() - start;
        const documentCalls = calls;
        const out = [];
        const search = performance.now();
        for (let i = 1; i <= 64; i++) {
            const result = ok(await index.search({ query: "lookup " + (unique ? i : i % 8), mode: "adaptive" }));
            assert.equal(result.length, unique ? 4 : 1);
            if (!unique) assert.equal(result[0].occurrences.length, 4);
            out.push(result);
        }
        const searchMs = performance.now() - search;
        const stats = ok(index.embeddingStatus()).cache;
        const queryCalls = calls - documentCalls;
        assert.equal(documentCalls, enabled && !unique ? 8 : 32);
        assert.equal(queryCalls, enabled && !unique ? 8 : 64);
        return {
            enabled,
            unique,
            lag,
            documentCalls,
            queryCalls,
            reads,
            ingestMs,
            searchMs,
            stats,
            hash: hash(JSON.stringify(out)),
        };
    } finally {
        index.close();
    }
}
const trials = [];
for (const lag of [0, 2])
    for (const unique of [false, true]) {
        for (let i = 0; i < 5; i++) {
            const pair = [];
            for (const enabled of i % 2 ? [true, false] : [false, true]) pair.push(await trial(enabled, unique, lag));
            assert.equal(pair[0].hash, pair[1].hash);
            assert.equal(pair[0].reads, pair[1].reads);
            trials.push(...pair);
        }
    }
writeFileSync(
    "audit/embedding-cache.json",
    JSON.stringify(
        {
            source: hash(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n")),
            node: process.version,
            platform: process.platform,
            trials,
        },
        null,
        2,
    ) + "\n",
);
for (const lag of [0, 2])
    for (const unique of [false, true])
        for (const enabled of [false, true]) {
            const rows = trials.filter((r) => r.lag === lag && r.unique === unique && r.enabled === enabled);
            const median = (key) => rows.map((r) => r[key]).sort((a, b) => a - b)[2];
            process.stdout.write(
                JSON.stringify([
                    lag,
                    unique,
                    enabled,
                    median("ingestMs"),
                    median("searchMs"),
                    rows[0].reads,
                    rows[0].stats,
                ]) + "\n",
            );
        }
