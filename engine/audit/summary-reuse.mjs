// End-to-end local API calls from compact through renderSummary, plus
// separate verification of all T2 bookmarks outside the measured interval.
import { openContextIndex } from "../dist/index.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpus, tmpdir } from "node:os";
import { mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const root = realpathSync(tmpdir());
const sha = (text) => createHash("sha256").update(text).digest("hex");
const texts = Array.from({ length: 6 }, (_, i) => Buffer.from("entry" + i + " " + "detail ".repeat(480)));
const ok = (r) => {
    assert.ok(r.ok, r.code);
    return r.value;
};
const lagMs = 8;
async function session(reuse) {
    const rows = [];
    let calls = 0,
        selectedBytes = 0,
        reads = 0;
    const host = {
        authorize: () => ({ principalId: "p", scopeId: "demo", sessionId: "s", version: 1 }),
        async readSource(s, originRef) {
            const seq = Number(originRef.slice(1));
            reads++;
            return { ...s, originRef, seq, occurredAt: seq, visibility: "indexable", bytes: texts[seq - 1] };
        },
        localTokenizer: { revision: "bytes", count: (text) => ({ upper: Buffer.byteLength(text), revision: "bytes" }) },
        localCompaction: {
            render: true,
            modelId: "selector-v1",
            promptVersion: "p1",
            isSealed: (_, events, rev) =>
                rev >= 4 && events.every((e) => e.seq <= 4 && e.sha256 === sha(texts[e.seq - 1])),
            async select(payload) {
                calls++;
                selectedBytes += Buffer.byteLength(payload);
                const { entries, generation } = JSON.parse(payload);
                await delay(lagMs);
                return JSON.stringify(
                    entries.map(({ ref }) => ({
                        kind: "fact",
                        ref,
                        startByte: 0,
                        endByte: generation === 1 ? 768 : 6,
                    })),
                );
            },
        },
    };
    const dirs = [];
    let dir;
    try {
        for (let revision = 4; revision <= 6; revision++) {
            if (!reuse || !dir) {
                dir = mkdtempSync(join(root, "bc2-reuse-"));
                dirs.push(dir);
            }
            const index = openContextIndex(host, { privateDirectory: dir });
            try {
                for (let n = reuse && revision > 4 ? revision : 1; n <= revision; n++)
                    ok(await index.ingest({ originRef: "m" + n }));
                calls = selectedBytes = reads = 0;
                const cpu = process.cpuUsage();
                const start = performance.now();
                const ids = [];
                for (const n of [1, 3])
                    ids.push(ok(await index.compact({ revision, events: ["m" + n, "m" + (n + 1)] })).id);
                const top = ok(await index.compact({ revision, children: ids }));
                const result = ok(await index.renderSummary({ revision, id: top.id, maxTokens: 4096 }));
                const us = Math.round(1000 * (performance.now() - start));
                const elapsed = process.cpuUsage(cpu);
                const row = {
                    revision,
                    calls,
                    selectedBytes,
                    reads,
                    ids: [...ids, top.id],
                    viewHash: sha(result.json),
                    price: result.tokens.upper,
                    compared: result.comparedTokens,
                    us,
                    cpuUs: elapsed.user + elapsed.system,
                    rss: process.memoryUsage().rss,
                };
                const { coverage, entries, authority, generation } = JSON.parse(result.json);
                assert.equal(authority, "data");
                assert.equal(generation, 2);
                assert.equal(entries.length, 4);
                assert.equal(coverage.length, 4);
                for (const [i, mark] of coverage.entries()) {
                    assert.equal(mark.revision, revision);
                    assert.equal(mark.sha256, sha(texts[i]));
                    const page = ok(await index.loadBookmark({ ref: mark.ref, revision }));
                    assert.deepEqual(Buffer.from(page.bytes), texts[i]);
                    assert.equal(page.nextByte, null);
                    assert.equal(entries[i].source, i);
                    assert.equal(entries[i].text, "entry" + i);
                }
                rows.push({ ...row, verified: coverage.length, shown: entries.length });
            } finally {
                index.close();
            }
        }
    } finally {
        for (const d of dirs) {
            assert.equal(realpathSync(d), d);
            assert.ok(dirname(d) === root && basename(d).startsWith("bc2-reuse-"));
            rmSync(d, { recursive: true, maxRetries: 3 });
        }
    }
    return rows;
}
const pairs = [];
for (let i = 0; i < 12; i++) {
    const first = i % 2 ? "reuse" : "fresh";
    const a = await session(first === "reuse"),
        b = await session(first === "fresh");
    pairs.push({ first, fresh: first === "fresh" ? a : b, reuse: first === "reuse" ? a : b });
}
const source = sha(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n"));
writeFileSync(
    "audit/summary-reuse.json",
    JSON.stringify(
        { platform: process.platform, node: process.version, cpu: cpus()[0]?.model, source, lagMs, pairs },
        null,
        2,
    ) + "\n",
);
