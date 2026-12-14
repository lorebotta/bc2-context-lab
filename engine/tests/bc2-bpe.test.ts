import test from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createByteBpeCounter, createContextOrchestrator, openContextIndex } from "../src/index.js";
import { enforceWireBudget } from "../src/bc2/wire-budget.js";

const read = (file: string) => readFileSync(new URL("./fixtures/bc2-bpe/" + file, import.meta.url), "utf8");
const artifact = read("tokenizer.json");
const oracle: { sha256: string; samples: [string, number][]; long: number; repeated: number } = JSON.parse(
    read("counts.json"),
);
const options = { artifact, sha256: oracle.sha256, revision: "plain-v1", render: (body: string) => body };
test("offline byte BPE matches the independent tokenizer including overlaps, Unicode and long runs", () => {
    const count = createByteBpeCounter(options);
    for (const [text, expected] of oracle.samples) assert.equal(count(text)?.upper, expected, JSON.stringify(text));
    assert.equal(count('{"field":true,"id":1234}'.repeat(10000))?.upper, oracle.long);
    assert.equal(count("a".repeat(65537))?.upper, oracle.repeated);
    assert.equal(count("Hello world")?.upper, 2);
});
test("reject malformed or unsupported tokenizers, even when the artifact matches its pin", () => {
    const base = JSON.parse(artifact);
    const model = base.model;
    const overrides = [
        { unknown_transform: true },
        { pre_tokenizer: { ...base.pre_tokenizer, split: true } },
        { pre_tokenizer: { ...base.pre_tokenizer, use_regex: true } },
        { pre_tokenizer: null },
        { normalizer: { type: "NFC" } },
        { added_tokens: [{}] },
        { truncation: {} },
        { padding: {} },
        { post_processor: {} },
        ...[
            { new_rule: true },
            { ignore_merges: true },
            { dropout: 0.1 },
            { type: "WordPiece" },
            {
                merges: [
                    ["a", "a"],
                    ["a", "a"],
                    ...model.merges.slice(2),
                ],
            },
            { vocab: { ...model.vocab, a: model.vocab.b } },
            { vocab: { ...model.vocab, "!": undefined } },
            { vocab: { ...model.vocab, a: -1 } },
            { merges: [["a", "unknown"], ...model.merges.slice(1)] },
            { merges: [["aaa", "a"], ...model.merges.slice(1)] },
        ].map((change) => ({ model: { ...model, ...change } })),
    ];
    for (const change of overrides) {
        const artifact = JSON.stringify({ ...base, ...change });
        const sha256 = createHash("sha256").update(artifact).digest("hex");
        assert.throws(() => createByteBpeCounter({ ...options, artifact, sha256 }), /PROVIDER_LIMIT/);
    }
    assert.throws(() => createByteBpeCounter({ ...options, artifact: artifact + " " }), /PROVIDER_LIMIT/);
    assert.throws(() => createByteBpeCounter({ ...options, revision: "" }), /PROVIDER_LIMIT/);
});
test("unknown templates, invalid UTF-16, excess data or template failure give no reading", () => {
    const count = createByteBpeCounter(options);
    for (const text of ["", "\ud800", "\udfff", "a".repeat(1024 ** 2 + 1), "漢".repeat(400000)])
        assert.equal(count(text), null);
    for (const render of [
        () => null,
        () => {
            throw new Error("sensitive content");
        },
    ])
        assert.equal(createByteBpeCounter({ ...options, render })("x"), null);
});
test("the deployment template, revision and complete wire determine both admission and strict staged shrink", async () => {
    const count = createByteBpeCounter({
        ...options,
        render: (body) => {
            const request = JSON.parse(body);
            if (Object.keys(request).sort().join() !== "input,model" || typeof request.input !== "string") return null;
            return "Hello world" + request.input;
        },
    });
    const endpoint = "http://127.0.0.1:9/v1/responses";
    const profile = {
        endpoint,
        model: "demo",
        wire: "responses" as const,
        window: 10,
        maxInput: 6,
        maxOutput: 3,
        margin: 1,
        revision: "plain-v1",
        count,
    };
    const app = createContextOrchestrator([profile]);
    const serialize = (input: string) => JSON.stringify({ input, model: "demo" });
    const fits = serialize("aaaaaa!");
    const overflow = serialize("aaaaaa!!");
    const check = (body: string) => enforceWireBudget(endpoint, { body, method: "POST" });
    app.run(() => {
        check(fits);
        assert.throws(() => check(overflow));
        assert.throws(() => check(JSON.stringify({ input: "a", model: "demo", tools: [] })));
    });
    const stale = createContextOrchestrator([{ ...profile, revision: "plain-v2" }]);
    stale.run(() => assert.throws(() => check(fits)));
    let committed = 0;
    for (const body of [serialize("!!!!!"), fits]) {
        const result = await app.prepare({
            endpoint,
            body: overflow,
            signal: new AbortController().signal,
            stage: async () => ({
                body,
                commit: async () => {
                    committed++;
                    return true;
                },
            }),
        });
        assert.equal(result.ok, body === fits);
        if (result.ok) assert.equal(result.input, 6);
    }
    assert.equal(committed, 1);
});

test("paged load measures actual UTF-8 prefixes with the pinned ByteLevel tokenizer", async (t) => {
    const count = createByteBpeCounter(options);
    const index = openContextIndex({
        authorize: () => ({ principalId: "p", scopeId: "repo", sessionId: "s", version: 1 }),
        async readSource(s, originRef) {
            return {
                ...s,
                originRef,
                seq: 1,
                occurredAt: 123,
                visibility: "indexable",
                bytes: Buffer.from("Hello world"),
            };
        },
        localTokenizer: { revision: options.revision, count },
    });
    t.after(() => index.close());
    assert.ok((await index.ingest({ originRef: "m1" })).ok);
    const result = await index.search({ query: "Hello" });
    assert.ok(result.ok);
    const [{ ref, revision }] = result.value;
    const first = await index.load({ ref, revision, maxTokens: 1 });
    assert.ok(first.ok);
    assert.deepEqual(first.value.tokens, { upper: 1, revision: "plain-v1" });
    assert.equal(Buffer.from(first.value.bytes).toString(), "Hello");
    assert.equal(first.value.nextByte, 5);
    const next = await index.load({ ref, revision, cursor: first.value.nextByte, maxTokens: 1 });
    assert.ok(next.ok);
    assert.equal(Buffer.from(next.value.bytes).toString(), " world");
    assert.equal(next.value.nextByte, null);
    assert.deepEqual(next.value.tokens, first.value.tokens);
});
