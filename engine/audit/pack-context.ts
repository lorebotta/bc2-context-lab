// Development diagnostic. Known text spans in synthetic authorized originals.
// A match on the query alone is not sufficient to recover the target fact.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { cpus } from "node:os";
import { openContextIndex } from "../src/bc2/retrieval/hybrid-search.js";
import { createByteBpeCounter } from "../src/bc2/cognitive/byte-bpe.js";
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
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
const offsets = [0, 24, 96, 256];
const caps = [256, 320, 512, 1024];
const items = cases.flatMap(([label, answer]) =>
    offsets.map((offset) => {
        const query = label + "_" + offset;
        const text = "z".repeat(300) + " " + query + " " + ".".repeat(offset) + answer + " " + "q".repeat(300);
        return { text, query, answer, offset };
    }),
);
const artifact = readFileSync("tests/fixtures/bc2-bpe/tokenizer.json", "utf8");
const { sha256 } = JSON.parse(readFileSync("tests/fixtures/bc2-bpe/counts.json", "utf8"));
const revision = "plain-v1";
const count = createByteBpeCounter({ artifact, sha256, revision, render: (text) => text });
let measurements = 0;
const index = openContextIndex({
    authorize: () => ({ principalId: "p", scopeId: "a", sessionId: "s", version: 1 }),
    async readSource(s, originRef) {
        const seq = Number(originRef.slice(1));
        return {
            ...s,
            originRef,
            seq,
            occurredAt: seq,
            visibility: "indexable",
            bytes: Buffer.from(items[seq - 1].text),
        };
    },
    localTokenizer: {
        revision,
        count(text) {
            measurements++;
            return count(text);
        },
    },
});
try {
    for (let i = 1; i <= items.length; i++) assert.ok((await index.ingest({ originRef: "m" + i })).ok);
    const rows = [];
    for (const cap of caps) {
        for (const [id, { query, offset, answer, text }] of items.entries()) {
            const ms = [];
            let prior: string | undefined;
            let kept = false,
                charge = 0,
                calls = 0;
            for (let iteration = 0; iteration < 5; iteration++) {
                measurements = 0;
                const t = performance.now();
                const result = await index.pack({ query, mode: "adaptive", maxTokens: cap });
                ms.push(performance.now() - t);
                calls = Math.max(calls, measurements);
                assert.ok(calls <= 62);
                if (result.ok) {
                    const { json, tokens } = result.value;
                    assert.equal(tokens.upper, count(json)?.upper);
                    charge = tokens.upper;
                    assert.ok(charge <= cap);
                    const [row] = JSON.parse(json).evidence;
                    assert.equal(row.text, Buffer.from(text).subarray(row.startByte, row.endByte).toString());
                    assert.equal(row.sha256, hash(row.text));
                    assert.ok(row.text.includes(query));
                    kept = row.text.includes(answer);
                    if (prior) assert.equal(hash(json), prior);
                    prior = hash(json);
                } else {
                    assert.equal(result.code, "BUDGET_EXCEEDED");
                    if (prior) assert.equal(result.code, prior);
                    prior = result.code;
                }
            }
            rows.push({ cap, id, offset, kept, charge, calls, prior, ms });
        }
    }
    const summary = caps.map((cap) => {
        const a = rows.filter((r) => r.cap === cap);
        const times = a.flatMap((row) => row.ms).sort((a, b) => a - b);
        return {
            cap,
            n: a.length,
            admitted: a.filter((x) => x.charge > 0).length,
            kept: a.filter((x) => x.kept).length,
            maxCalls: Math.max(...a.map((row) => row.calls)),
            p95: times[Math.ceil(times.length * 0.95) - 1],
        };
    });
    const checksums = Object.fromEntries(
        ["audit/pack-context.ts", "src/bc2/retrieval/evidence-pack.ts", "src/bc2/retrieval/hybrid-search.ts"].map(
            (path) => [path, hash(readFileSync(path, "utf8").replaceAll("\r\n", "\n"))],
        ),
    );
    const out = process.argv.includes("--baseline") ? "audit/pack-baseline.json" : "audit/pack-context.json";
    writeFileSync(
        out,
        JSON.stringify({ node: process.version, cpu: cpus()[0]?.model, checksums, sha256, summary, rows }, null, 2) +
            "\n",
    );
    console.log(summary);
} finally {
    index.close();
}
