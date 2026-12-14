import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpus } from "node:os";
import { writeFileSync, readFileSync } from "node:fs";
import { openContextIndex } from "../src/bc2/retrieval/hybrid-search.js";
const scope = { principalId: "p", scopeId: "a", sessionId: "u", version: 1 };
const n = 256,
    size = 65536;
const positive = "parse::項目",
    negative = "parse::項日";
const offset = size - 4096 - 5;
const input = Buffer.from("z".repeat(offset) + positive + "q".repeat(size - offset - Buffer.byteLength(positive)));
assert.equal(input.length, size);
const idle = Buffer.alloc(size, 97);
const index = openContextIndex({
    authorize: () => scope,
    async readSource(s, originRef) {
        const seq = Number(originRef.slice(1));
        return { ...s, originRef, seq, occurredAt: seq, visibility: "indexable", bytes: seq === n ? input : idle };
    },
});
try {
    for (let seq = 1; seq <= n; seq++)
        assert.deepEqual(await index.ingest({ originRef: "m" + seq }), { ok: true, value: { revision: seq } });
    const timings: { hit: number[]; miss: number[] } = { hit: [], miss: [] };
    const sha256 = createHash("sha256").update(positive).digest("hex");
    for (let i = 0; i < 5; i++) {
        for (const query of i % 2 ? [negative, positive] : [positive, negative]) {
            const start = performance.now();
            const result = await index.search({ query, mode: "adaptive" });
            const ms = performance.now() - start;
            if (query === negative) {
                assert.deepEqual(result, { ok: false, code: "NO_MATCH", retryable: false });
                timings.miss.push(ms);
            } else {
                assert.ok(result.ok);
                assert.equal(result.value.length, 1);
                const [hit] = result.value;
                assert.equal(hit.revision, n);
                assert.equal(hit.boundary?.startByte, offset);
                assert.equal(hit.boundary?.sha256, sha256);
                assert.equal(hit.boundary?.next.startByte, size - 4096);
                timings.hit.push(ms);
            }
        }
    }
    const checksums = Object.fromEntries(
        ["audit/lexical-long.ts", "src/bc2/memory/episodic.ts", "src/bc2/retrieval/hybrid-search.ts"].map((path) => [
            path,
            createHash("sha256").update(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).digest("hex"),
        ]),
    );
    const report = {
        checksums,
        node: process.version,
        cpu: cpus()[0]?.model,
        sourceBytes: n * size,
        n,
        size,
        offset,
        sha256,
        timings,
        maxRSSKiB: process.resourceUsage().maxRSS,
    };
    writeFileSync("audit/lexical-long.json", JSON.stringify(report, null, 2) + "\n");
    console.log(timings);
} finally {
    index.close();
}
