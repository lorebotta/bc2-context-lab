// Synthetic ordered append + query via the actual host port. No inference model.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { openContextIndex } from "../src/bc2/retrieval/hybrid-search.js";
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const files = [
    "audit/vector-cost.ts",
    "src/bc2/retrieval/vector-index.ts",
    "src/bc2/retrieval/hybrid-search.ts",
    "src/bc2/memory/episodic.ts",
];
const checksums = Object.fromEntries(
    files.map((path) => [path, hash(readFileSync(path, "utf8").replaceAll("\r\n", "\n"))]),
);
const scope = { principalId: "bench", scopeId: "project", sessionId: "session", version: 1 };
const dimension = 64;
function vector(text: string) {
    const key = hash(text);
    return Float32Array.from(key, (digit) => parseInt(digit, 16) - 7.5);
}
const index = openContextIndex({
    authorize: () => scope,
    async readSource(s, originRef) {
        const seq = Number(originRef.slice(1));
        return { ...s, originRef, seq, occurredAt: seq, visibility: "indexable", bytes: Buffer.from("entry " + seq) };
    },
    localEmbedding: {
        modelId: "fixture",
        revision: "one",
        preprocess: "raw",
        dimension,
        minCosine: 0.98,
        async embed(texts) {
            return texts.map(vector);
        },
    },
});
const checkpoints = [];
let appendMs = 0,
    vectorizeMs = 0;
try {
    for (let i = 1; i <= 10000; i++) {
        const request = { originRef: "m" + i };
        const t = performance.now();
        const saved = await index.ingest(request);
        const start = performance.now();
        const rows = await index.vectorize(request);
        const end = performance.now();
        assert.ok(saved.ok && saved.value.revision === i);
        assert.ok(rows.ok && rows.value.indexed === 1);
        appendMs += start - t;
        vectorizeMs += end - start;
        if (i % 1000 === 0) {
            const ms = [];
            let digest = "";
            for (let k = 0; k < 6; k++) {
                const input = "entry " + Math.floor(i / 2);
                const start = performance.now();
                const r = await index.search({ query: input, mode: "adaptive" });
                ms.push(performance.now() - start);
                assert.ok(r.ok && !r.degraded);
                assert.equal(r.value[0].sha256, hash(input));
                const value = hash(JSON.stringify(r.value));
                if (k > 0) assert.equal(value, digest);
                digest = value;
            }
            const warm = [...ms.slice(1)].sort((a, b) => a - b);
            checkpoints.push({
                i,
                appendMs,
                vectorizeMs,
                firstMs: ms[0],
                warmMs: ms.slice(1),
                medianMs: warm[2],
                digest,
            });
            appendMs = 0;
            vectorizeMs = 0;
        }
    }
    const report = {
        checksums,
        dimension,
        cpu: cpus()[0]?.model,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        maxRSSKiB: process.resourceUsage().maxRSS,
        checkpoints,
    };
    writeFileSync("audit/vector-cost.json", JSON.stringify(report, null, 2) + "\n");
    console.log(checkpoints.map(({ i, appendMs, vectorizeMs, medianMs }) => [i, appendMs, vectorizeMs, medianMs]));
} finally {
    index.close();
}
