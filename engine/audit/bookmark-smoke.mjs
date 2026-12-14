// End-to-end development check through the built public API. Only synthetic
// text. The oracle operates on the original byte offsets, independent of SQL.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { openContextIndex } from "../dist/index.js";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const bytes = Buffer.from("bookmark " + "A界🦀é".repeat(6500) + " fine");
const starts = [];
for (let i = 0; i < bytes.length; i++) if ((bytes[i] & 192) !== 128) starts.push(i);
starts.push(bytes.length);
let seed = 92357;
const random = (n) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
const spans = Array.from({ length: 64 }, (_, i) => {
    const first = random(1600);
    const startByte = starts[first];
    const endByte = starts[Math.min(starts.length - 1, first + 1 + random(1 << (i % 15)))];
    return { startByte, endByte, maxBytes: [31, 127, 1024, 4096][i % 4] };
});
const index = openContextIndex({
    authorize: () => ({ principalId: "mock", scopeId: "demo", sessionId: "session", version: 1 }),
    async readSource(s, originRef) {
        return { ...s, originRef, seq: 1, occurredAt: 0, visibility: "indexable", bytes };
    },
});
function value(result) {
    if (!result.ok) throw Error(result.code);
    return result.value;
}
const rounds = [];
try {
    value(await index.ingest({ originRef: "source" }));
    const [hit] = value(await index.search({ query: "bookmark" }));
    for (let i = 0; i < 5; i++) {
        const samples = [];
        for (const { startByte, endByte, maxBytes } of spans) {
            const begin = performance.now();
            const saved = value(await index.bookmark({ ref: hit.ref, revision: hit.revision, startByte, endByte }));
            const receipt = sha(bytes.subarray(startByte, endByte));
            assert.equal(saved.sha256, receipt);
            let cursor = startByte;
            const parts = [];
            while (cursor < endByte) {
                const page = value(
                    await index.loadBookmark({ ref: saved.ref, cursor, revision: hit.revision, maxBytes }),
                );
                assert.equal(page.range.startByte, cursor);
                assert.ok(page.bytes.length > 0 && page.bytes.length <= maxBytes);
                assert.equal(page.bytes.buffer.byteLength, page.bytes.length);
                assert.equal(page.range.sha256, sha(page.bytes));
                new TextDecoder("utf-8", { fatal: true }).decode(page.bytes);
                parts.push(page.bytes);
                cursor += page.bytes.length;
                assert.equal(page.range.endByte, cursor);
                assert.equal(page.nextByte, cursor === endByte ? null : cursor);
            }
            assert.deepEqual(Buffer.concat(parts), bytes.subarray(startByte, endByte));
            samples.push({
                startByte,
                endByte,
                maxBytes,
                pages: parts.length,
                receipt,
                ms: +(performance.now() - begin).toFixed(3),
            });
        }
        rounds.push(samples);
    }
} finally {
    index.close();
}
const timings = rounds
    .flat()
    .map((s) => s.ms)
    .sort((a, b) => a - b);
const percentile = (q) => timings[Math.ceil(q * timings.length) - 1];
const report = {
    seed: 92357,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    script: sha(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n")),
    source: sha(bytes),
    trials: timings.length,
    pages: rounds.flat().reduce((n, s) => n + s.pages, 0),
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
};
writeFileSync("audit/bookmark-smoke.json", JSON.stringify({ ...report, rounds }, null, 2) + "\n");
process.stdout.write(JSON.stringify(report) + "\n");
