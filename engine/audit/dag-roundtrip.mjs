// End-to-end development probe of the packaged API. Synthetic text,
// synchronous byte pricing and a deterministic in-process range selector.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { openContextIndex } from "../dist/index.js";
const hash = (data) => createHash("sha256").update(data).digest("hex");
const texts = Array.from({ length: 8 }, (_, i) =>
    Buffer.from("note" + i + " " + ("facts " + i + " ").repeat(800) + "🦀" + "界".repeat(300)),
);
const ok = (result) => {
    if (!result.ok) throw Error(result.code);
    return result.value;
};
const directory = realpathSync(tmpdir());
const trials = [];
for (let n = 0; n < 5; n++) {
    const privateDirectory = mkdtempSync(join(directory, "bc2-dag-smoke-"));
    let calls = 0;
    const host = {
        authorize: () => ({ principalId: "p", scopeId: "demo", sessionId: "s", version: 1 }),
        async readSource(s, originRef) {
            const seq = Number(originRef.slice(1));
            return { ...s, seq, occurredAt: seq, originRef, visibility: "indexable", bytes: texts[seq - 1] };
        },
        localTokenizer: { revision: "bytes", count: (text) => ({ revision: "bytes", upper: Buffer.byteLength(text) }) },
        localCompaction: {
            modelId: "synthetic-v1",
            promptVersion: "p1",
            isSealed: (s, events, revision) =>
                (revision===8 || revision===9) && events.every((e) => hash(texts[e.seq - 1]) === e.sha256),
            async select(input) {
                calls++;
                const { generation, entries } = JSON.parse(input);
                return JSON.stringify(
                    entries
                        .filter((e) => e.startByte === 0)
                        .map((e) => ({
                            kind: "fact",
                            ref: e.ref,
                            startByte: 0,
                            endByte: generation === 1 ? 768 : 5,
                        })),
                );
            },
        },
        confirmForget: () => true,
    };
    let index;
    try {
        const open = () => openContextIndex(host, { privateDirectory });
        index = open();
        for (let i = 1; i <= 8; i++) ok(await index.ingest({ originRef: "m" + i }));
        const start = performance.now();
        const leaves = [];
        for (let i = 1; i <= 8; i += 2)
            leaves.push(ok(await index.compact({ revision: 8, events: ["m" + i, "m" + (i + 1)] })));
        const task = { revision: 8, children: leaves.map((x) => x.id) };
        const parent = ok(await index.compact(task));
        const elapsed = performance.now() - start;
        assert.equal(calls, 5);
        index.close();
        const cold = performance.now();
        index = open();
        const saved = ok(await index.compact(task));
        const view = ok(await index.loadSummary({ id: saved.id }));
        const reopen = performance.now() - cold;
        assert.deepEqual(saved, parent);
        assert.equal(calls, 5);
        assert.equal(view.entries.length, 8);
        assert.equal(view.coverage.length, 8);
        const hashes = [];
        let pages = 0;
        for (const [i, bookmark] of view.coverage.entries()) {
            assert.equal(view.entries[i].text, "note" + i);
            const parts = [];
            for (let cursor = 0; cursor < texts[i].length;) {
                const page = ok(await index.loadBookmark({ ref: bookmark.ref, cursor, revision: 8, maxBytes: 1024 }));
                assert.ok(page.bytes.length > 0 && page.bytes.length <= 1024);
                cursor += page.bytes.length;
                assert.equal(page.nextByte, cursor < texts[i].length ? cursor : null);
                parts.push(page.bytes);
                pages++;
            }
            const original = Buffer.concat(parts);
            assert.deepEqual(original, texts[i]);
            hashes.push(hash(original));
        }
        ok(index.forget(ok(index.previewForget({ originRef: "m3" }))));
        const removed = [];
        for (const node of [...leaves, parent]) {
            const out = await index.loadSummary({ id: node.id });
            if (!out.ok) {
                assert.equal(out.code, "SOURCE_GONE");
                removed.push(node.id);
            }
        }
        assert.deepEqual(removed, [leaves[1].id, parent.id]);
        trials.push({
            calls,
            pages,
            hashes,
            removed,
            elapsed,
            reopen,
            nodes: [...leaves, parent].map(({ id, inputTokens, outputTokens, generation }) => ({
                id,
                inputTokens,
                outputTokens,
                generation,
            })),
        });
    } finally {
        index?.close();
        assert.equal(realpathSync(privateDirectory), privateDirectory);
        rmSync(privateDirectory, { recursive: true, maxRetries: 3 });
    }
}
const data = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    source: hash(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n")),
    trials,
};
writeFileSync("audit/dag-roundtrip.json", JSON.stringify(data, null, 2) + "\n");
process.stdout.write(
    JSON.stringify(trials.map((t) => [t.calls, t.pages, t.removed.length, t.elapsed, t.reopen])) + "\n",
);
