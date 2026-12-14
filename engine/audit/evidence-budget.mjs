// Packaged, offline planning only. The serializer is a synthetic host.
// Count UTF-8 bytes as tokens, including JSON escaping in the final request.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { openContextIndex, createContextOrchestrator } from "../dist/index.js";
const hash = (text) => createHash("sha256").update(text).digest("hex");
const size = (text) => Buffer.byteLength(text);
const endpoint = "http://127.0.0.1:9/synthetic";
const model = "fixture";
const capacity = 4096 - 512 - 128;
function serialize(wire, base, extra) {
    const entries = extra === undefined ? [base] : [base, extra];
    const messages = entries.map((content) => ({ role: "user", content }));
    if (wire === "google")
        return JSON.stringify({
            model,
            generationConfig: { maxOutputTokens: 512 },
            contents: entries.map((text) => ({ role: "user", parts: [{ text }] })),
        });
    if (wire === "responses") return JSON.stringify({ model, max_output_tokens: 512, input: messages });
    if (wire === "anthropic") return JSON.stringify({ model, max_tokens: 512, messages });
    return JSON.stringify({ model, max_completion_tokens: 512, messages });
}
async function trial(wire, scenario, adaptive) {
    const remaining = { roomy: 1800, tight: 680, exhausted: 0, escaping: 680 }[scenario];
    const filler = "x".repeat(capacity - remaining - size(serialize(wire, "")));
    const base = serialize(wire, filler);
    const overhead = size(serialize(wire, filler, "")) - size(base) + 64;
    const source = Buffer.from("evidence " + (scenario === "escaping" ? '"' : "y").repeat(900));
    let counts = 0,
        reads = 0,
        recoveryEntries = 0;
    const app = createContextOrchestrator([
        {
            endpoint,
            model,
            wire,
            revision: "bytes",
            window: 4096,
            maxOutput: 1024,
            maxInput: 3800,
            margin: 128,
            count: (text) => {
                counts++;
                return { revision: "bytes", upper: size(text) };
            },
        },
    ]);
    const index = openContextIndex({
        authorize: () => ({ principalId: "p", scopeId: "a", sessionId: "s", version: 1 }),
        async readSource(s, originRef) {
            reads++;
            return { ...s, originRef, seq: 1, occurredAt: 1, visibility: "indexable", bytes: source };
        },
        localTokenizer: { revision: "bytes", count: (text) => ({ revision: "bytes", upper: size(text) }) },
        localEvidenceBudget: adaptive ? () => app.evidenceBudget(endpoint, base, overhead) : undefined,
    });
    try {
        assert.ok((await index.ingest({ originRef: "m1" })).ok);
        const elapsedUs = [];
        let original;
        for (let i = 0; i < 11; i++) {
            counts = reads = recoveryEntries = 0;
            const start = performance.now();
            const pack = await index.pack({ query: "evidence", maxTokens: 4096 });
            let body = null,
                accepted = false;
            if (pack.ok) {
                body = serialize(wire, filler, pack.value.json);
                const result = await app.prepare({
                    endpoint,
                    body,
                    signal: new AbortController().signal,
                    async stage() {
                        recoveryEntries++;
                        return null;
                    },
                });
                accepted = result.ok;
                if (result.ok) assert.equal(result.body, body);
                else assert.equal(result.code, "BUDGET_EXCEEDED");
            } else assert.equal(pack.code, "BUDGET_EXCEEDED");
            const us = Math.round(1000 * (performance.now() - start));
            const sample = {
                wire,
                scenario,
                adaptive,
                capacity,
                base: size(base),
                baseHash: hash(base),
                overhead,
                allowance: adaptive ? Math.max(0, remaining - overhead) : 4096,
                packed: pack.ok ? pack.value.bytes : null,
                hasNeedle: pack.ok && JSON.parse(pack.value.json).evidence[0].text.includes("evidence"),
                incomplete: pack.ok && !!pack.incomplete,
                final: body && size(body),
                finalHash: body && hash(body),
                accepted,
                counts,
                reads,
                recoveryEntries,
            };
            if (!i) original = sample;
            else {
                assert.deepEqual(sample, original);
                elapsedUs.push(us);
            }
        }
        return { ...original, elapsedUs };
    } finally {
        index.close();
    }
}
const trials = [];
for (const wire of ["openai", "anthropic", "responses", "google"])
    for (const scenario of ["roomy", "tight", "exhausted", "escaping"])
        for (const adaptive of [false, true]) trials.push(await trial(wire, scenario, adaptive));
const source = hash(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n"));
writeFileSync(
    "audit/evidence-budget.json",
    JSON.stringify({ source, node: process.version, platform: process.platform, trials }, null, 2) + "\n",
);
