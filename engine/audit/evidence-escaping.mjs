// Independently reconstruct ADR 041 requests and compare against archived
// full-body hashes. Host counters differ only in one JSON encoding step.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { openContextIndex, createContextOrchestrator } from "../dist/index.js";
const hash = (text) => createHash("sha256").update(text).digest("hex");
const size = (text) => Buffer.byteLength(text);
const endpoint = "http://127.0.0.1:9/synthetic";
const model = "fixture";
function serialize(wire, ...texts) {
    const messages = texts.map((content) => ({ role: "user", content }));
    switch (wire) {
        case "google":
            return JSON.stringify({
                model,
                generationConfig: { maxOutputTokens: 512 },
                contents: messages.map(({ role, content }) => ({ role, parts: [{ text: content }] })),
            });
        case "openai":
            return JSON.stringify({ model, max_completion_tokens: 512, messages });
        case "anthropic":
            return JSON.stringify({ model, max_tokens: 512, messages });
        case "responses":
            return JSON.stringify({ model, max_output_tokens: 512, input: messages });
        default:
            throw new Error("unknown wire");
    }
}
async function replay({ wire, scenario, base, baseHash, capacity, overhead }) {
    const filler = "x".repeat(base - size(serialize(wire, "")));
    const body = serialize(wire, filler);
    assert.equal(hash(body), baseHash);
    assert.equal(overhead, size(serialize(wire, filler, "")) - base + 64);
    const text = "evidence " + (scenario === "escaping" ? '"' : "y").repeat(900);
    let counts, reads, recoveryEntries, localCounts, embedded;
    const app = createContextOrchestrator([
        {
            wire,
            model,
            endpoint,
            revision: "bytes",
            window: 4096,
            maxOutput: 1024,
            maxInput: 3800,
            margin: 128,
            count(raw) {
                counts++;
                return { revision: "bytes", upper: size(raw) };
            },
        },
    ]);
    const index = openContextIndex({
        authorize: () => ({ principalId: "p", scopeId: "a", sessionId: "s", version: 1 }),
        async readSource(s, originRef) {
            reads++;
            return { ...s, originRef, seq: 1, occurredAt: 1, visibility: "indexable", bytes: Buffer.from(text) };
        },
        localEvidenceBudget: () => app.evidenceBudget(endpoint, body, overhead),
        localTokenizer: {
            revision: "bytes",
            count(raw) {
                localCounts++;
                // The empty carrier already includes both enclosing quotes.
                return { revision: "bytes", upper: embedded ? size(JSON.stringify(raw)) - 2 : size(raw) };
            },
        },
    });
    async function run() {
        counts = reads = recoveryEntries = localCounts = 0;
        const start = performance.now();
        const pack = await index.pack({ query: "evidence", maxTokens: 4096 });
        const finalBody = pack.ok ? serialize(wire, filler, pack.value.json) : null;
        let accepted = false;
        if (finalBody) {
            const result = await app.prepare({
                endpoint,
                body: finalBody,
                signal: new AbortController().signal,
                async stage() {
                    recoveryEntries++;
                    return null;
                },
            });
            accepted = result.ok;
            if (accepted) assert.equal(result.body, finalBody);
            else assert.equal(result.code, "BUDGET_EXCEEDED");
        } else assert.equal(pack.code, "BUDGET_EXCEEDED");
        const us = Math.round(1000 * (performance.now() - start));
        const snippet = pack.ok ? JSON.parse(pack.value.json).evidence[0].text : "";
        assert.ok(text.startsWith(snippet));
        return {
            us,
            sample: {
                wire,
                scenario,
                base,
                baseHash,
                capacity,
                overhead,
                allowance: Math.max(0, capacity - base - overhead),
                counts,
                localCounts,
                reads,
                recoveryEntries,
                accepted,
                packed: pack.ok ? pack.value.bytes : null,
                cost: pack.ok ? pack.value.tokens.upper : null,
                final: finalBody && size(finalBody),
                finalHash: finalBody && hash(finalBody),
                hasNeedle: snippet.includes("evidence"),
                shown: size(snippet),
            },
        };
    }
    try {
        reads = 0;
        assert.ok((await index.ingest({ originRef: "m1" })).ok);
        const pair = {};
        for (let i = 0; i <= 10; i++)
            for (const arm of i % 2 ? ["embedded", "raw"] : ["raw", "embedded"]) {
                embedded = arm === "embedded";
                const { us, sample } = await run();
                if (!i) pair[arm] = { ...sample, elapsedUs: [] };
                else {
                    const { elapsedUs, ...reference } = pair[arm];
                    assert.deepEqual(sample, reference);
                    elapsedUs.push(us);
                }
            }
        return pair;
    } finally {
        index.close();
    }
}
const pairs = [];
const { trials } = JSON.parse(readFileSync("audit/evidence-budget.json", "utf8"));
for (const row of trials) if (row.adaptive) pairs.push(await replay(row));
const source = hash(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n"));
writeFileSync(
    "audit/evidence-escaping.json",
    JSON.stringify({ source, platform: process.platform, node: process.version, pairs }, null, 2) + "\n",
);
