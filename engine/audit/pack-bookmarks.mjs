// Same development questions as audit/pack-context.ts. The historical
// ordinary pack hash for each row must still match in the replay.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { openContextIndex, createByteBpeCounter } from "../dist/index.js";
const hash = (text) => createHash("sha256").update(text).digest("hex");
const cases = [
    ["retry_limit", "7 attempts"],
    ["branch_name", "release/week-4"],
    ["repo::owners", "storage team"],
    ["strumento", "analisi locale"],
    ["次の手順", "再起動"],
    ["scadenza", "giovedì"],
    ["issue#42", "fixed in r18"],
    ["pagina", "三十五"],
];
const items = cases.flatMap(([label, answer]) =>
    [0, 24, 96, 256].map((n) => {
        const query = label + "_" + n;
        return {
            query,
            answer,
            bytes: Buffer.from("z".repeat(300) + " " + query + " " + ".".repeat(n) + answer + " " + "q".repeat(300)),
        };
    }),
);
const artifact = readFileSync("tests/fixtures/bc2-bpe/tokenizer.json", "utf8");
const { sha256 } = JSON.parse(readFileSync("tests/fixtures/bc2-bpe/counts.json", "utf8"));
const revision = "plain-v1";
const count = createByteBpeCounter({ artifact, sha256, revision, render: (text) => text });
let calls = 0;
const index = openContextIndex({
    authorize: () => ({ principalId: "p", scopeId: "a", sessionId: "s", version: 1 }),
    async readSource(s, originRef) {
        const seq = Number(originRef.slice(1));
        return { ...s, originRef, seq, occurredAt: seq, visibility: "indexable", bytes: items[seq - 1].bytes };
    },
    localTokenizer: {
        revision,
        count(text) {
            calls++;
            return count(text);
        },
    },
});
async function trial(id, cap, method) {
    const { query, answer, bytes } = items[id];
    calls = 0;
    const start = performance.now();
    const out = await index[method]({ query, mode: "adaptive", maxTokens: cap });
    const us = Math.round(1000 * (performance.now() - start));
    assert.ok(calls <= 62);
    if (!out.ok) {
        assert.equal(out.code, "BUDGET_EXCEEDED");
        return { us, receipt: { digest: out.code, calls, kept: false, tokens: 0 } };
    }
    const { json, tokens } = out.value;
    assert.equal(count(json).upper, tokens.upper);
    assert.ok(tokens.upper <= cap);
    const data = JSON.parse(json);
    assert.equal(data.evidence.length, 1);
    const [e] = data.evidence;
    assert.ok(e.text.includes(query));
    let range = e;
    if (method === "packBookmarks") {
        const page = await index.loadBookmark({ ref: e.bookmark, revision: data.revision });
        assert.ok(page.ok);
        assert.equal(page.value.nextByte, null);
        assert.equal(Buffer.from(page.value.bytes).toString(), e.text);
        range = page.value.receipt;
    }
    assert.equal(range.sha256, hash(e.text));
    assert.equal(bytes.subarray(range.startByte, range.endByte).toString(), e.text);
    const textBytes = Buffer.byteLength(e.text);
    const receipt = {
        digest: hash(json),
        tokens: tokens.upper,
        kept: e.text.includes(answer),
        calls,
        textBytes,
        metadataBytes: out.value.bytes - textBytes,
    };
    return { receipt, us };
}
const rows = [];
try {
    for (let i = 1; i <= items.length; i++) assert.ok((await index.ingest({ originRef: "m" + i })).ok);
    for (const cap of [256, 320, 512, 1024])
        for (const id of items.keys()) {
            const row = { cap, id };
            const arms = ["pack", "packBookmarks"];
            for (let i = 0; i < 6; i++) {
                for (const method of arms) {
                    const { receipt, us } = await trial(id, cap, method);
                    if (!i) row[method] = { ...receipt, us: [], verified: 0 };
                    const { us: times, verified, ...first } = row[method];
                    assert.deepEqual(receipt, first);
                    times.push(us);
                    if (receipt.tokens) row[method].verified++;
                }
                arms.reverse();
            }
            rows.push(row);
        }
} finally {
    index.close();
}
const source = hash(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n"));
writeFileSync(
    "audit/pack-bookmarks.json",
    JSON.stringify({ node: process.version, cpu: cpus()[0]?.model, source, sha256, rows }, null, 2) + "\n",
);
