// Compare identical local selectors with and without durable admission.
// No network or provider. The "return" time ends after the three jobs
// are durable in queued mode. The full time includes their execution.
import { openContextIndex } from "../dist/index.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const texts = Array.from({ length: 6 }, (_, i) => Buffer.from("note" + i + " 🦀 " + "detail ".repeat(480)));
const root = realpathSync(tmpdir());
const ok = (out) => {
    assert.equal(out.ok, true, out.code);
    return out.value;
};
async function trial(mode, lag, restart) {
    const privateDirectory = mkdtempSync(join(root, "bc2-queue-"));
    const grants = { principalId: "p", scopeId: "demo", sessionId: "s", version: 1 };
    let calls = 0;
    const host = {
        authorize: () => grants,
        async readSource(s, originRef) {
            const seq = Number(originRef.slice(1));
            return { ...s, seq, occurredAt: seq, originRef, visibility: "indexable", bytes: texts[seq - 1] };
        },
        localTokenizer: { revision: "bytes", count: (text) => ({ revision: "bytes", upper: Buffer.byteLength(text) }) },
        localCompaction: {
            modelId: "synthetic-v1",
            promptVersion: "p1",
            isSealed: (s, events, rev) => rev === 6 && events.every((e) => sha(texts[e.seq - 1]) === e.sha256),
            async select(input) {
                calls++;
                if (lag) await delay(lag);
                const { entries } = JSON.parse(input);
                return JSON.stringify(entries.map(({ ref }) => ({ kind: "fact", ref, startByte: 0, endByte: 5 })));
            },
        },
    };
    const open = () => openContextIndex(host, { privateDirectory });
    let index;
    try {
        index = open();
        for (let i = 1; i <= 6; i++) ok(await index.ingest({ originRef: "m" + i }));
        assert.equal(ok(await index.runNextCompaction()), null);
        assert.equal(calls, 0);
        const start = performance.now();
        const ids = [];
        for (const n of [1, 3, 5]) {
            const req = { revision: 6, events: ["m" + n, "m" + (n + 1)] };
            const out = mode === "queued" ? ok(await index.scheduleCompaction(req)) : ok(await index.compact(req));
            ids.push(out.id);
        }
        const returned = performance.now() - start;
        const before = calls;
        if (mode === "queued") {
            assert.equal(before, 0);
            if (restart) {
                index.close();
                index = open();
            }
            for (const id of ids) assert.equal(ok(await index.runNextCompaction()).id, id);
        }
        const elapsed = performance.now() - start;
        assert.equal(calls, 3);
        assert.equal(ok(await index.runNextCompaction()), null);
        index.close();
        index = open();
        for (const [i, id] of ids.entries()) {
            const req = { revision: 6, events: ["m" + (2 * i + 1), "m" + (2 * i + 2)] };
            assert.deepEqual(ok(await index.scheduleCompaction(req)), { id, state: "ready" });
            const view = ok(await index.loadSummary({ id }));
            assert.equal(view.coverage.length, 2);
            for (const [j, bookmark] of view.coverage.entries()) {
                const expected = texts[2 * i + j];
                assert.deepEqual(Buffer.from(ok(await index.loadBookmark({ ref: bookmark.ref })).bytes), expected);
            }
        }
        assert.equal(calls, 3);
        return { mode, lag, restart, returned, elapsed, calls, before, ids };
    } finally {
        index?.close();
        assert.equal(realpathSync(privateDirectory), privateDirectory);
        rmSync(privateDirectory, { recursive: true, maxRetries: 3 });
    }
}
const rows = [];
for (const lag of [0, 15]) {
    for (let i = 0; i < 10; i++) {
        for (const mode of i % 2 ? ["queued", "direct"] : ["direct", "queued"])
            rows.push(await trial(mode, lag, false));
    }
}
for (let i = 0; i < 5; i++) rows.push(await trial("queued", 0, true));
for (const r of rows) assert.deepEqual(r.ids, rows[0].ids);
const data = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    source: sha(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n")),
    rows,
};
writeFileSync("audit/summary-queue.json", JSON.stringify(data, null, 2) + "\n");
for (const lag of [0, 15])
    for (const mode of ["direct", "queued"]) {
        const sample = rows.filter((r) => r.lag === lag && r.mode === mode && !r.restart);
        const median = (key) => {
            const values = sample.map((r) => r[key]).sort((a, b) => a - b);
            return (values[4] + values[5]) / 2;
        };
        process.stdout.write(
            JSON.stringify({ lag, mode, returned: median("returned"), elapsed: median("elapsed") }) + "\n",
        );
    }
