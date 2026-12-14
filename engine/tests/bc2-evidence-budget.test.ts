import test from "node:test";
import assert from "node:assert/strict";
import { createContextOrchestrator, openContextIndex } from "../src/index.js";
import type { Deployment } from "../src/bc2/cognitive/deployment-meter.js";
import { enforceWireBudget } from "../src/bc2/wire-budget.js";

const endpoint = "http://127.0.0.1:9/v1/responses";
const body = (n: number, output = 100, c = "x") =>
    JSON.stringify({ model: "fixture", input: c.repeat(n), max_output_tokens: output });
const profile: Deployment = {
    endpoint,
    wire: "responses",
    model: "fixture",
    revision: "bytes",
    window: 4096,
    maxInput: 3800,
    maxOutput: 1024,
    margin: 128,
    count: (text) => ({ upper: Buffer.byteLength(text), revision: "bytes" }),
};
function ok<T>(out: { ok: true; value: T } | { ok: false; code: string }) {
    if (!out.ok) assert.fail(out.code);
    return out.value;
}
test("M01 evidence budget uses separate input and output limits, margin, base request and insertion overhead", () => {
    const app = createContextOrchestrator([profile]);
    for (const output of [1, 100, 168, 169, 1024]) {
        const base = body(200, output);
        const available = Math.min(3800, 4096 - 128 - output) - Buffer.byteLength(base) - 27;
        const budget = app.evidenceBudget(endpoint, base, 27);
        assert.equal(budget?.maxTokens, available);
        assert.equal(budget?.tokenizer, "bytes");
        assert.ok(Object.isFrozen(budget));
        assert.doesNotMatch(JSON.stringify(budget), /xxxx|fixture|http/);
        assert.deepEqual(app.evidenceBudget(endpoint, base, 27), budget);
        assert.notDeepEqual(app.evidenceBudget(endpoint, body(200, output, "z"), 27), budget);
    }
    for (const bad of [NaN, Infinity, -1, 0.5, 9999]) assert.equal(app.evidenceBudget(endpoint, body(1), bad), null);
    for (const raw of ["{}", body(5000), body(1, 1025), "bad json"])
        assert.equal(app.evidenceBudget(endpoint, raw, 0), null);
    assert.equal(app.evidenceBudget(endpoint + "/unknown", body(1), 0), null);
    const other = createContextOrchestrator([profile]);
    other.run(() => assert.equal(app.evidenceBudget(endpoint, body(100), 0), null));
});

test("M01 pack adapts inside the host cap and never licenses an oversized final request", async (t) => {
    const app = createContextOrchestrator([profile]);
    let raw = body(100);
    let source = "evidence " + "y".repeat(900);
    let onBudget = () => {};
    let reads = 0;
    let onRead = () => {};
    let grant = true;
    const index = openContextIndex({
        authorize: () => ({ principalId: "p", scopeId: "a", sessionId: "s", version: 1 }),
        async readSource(s, originRef) {
            reads++;
            onRead();
            return { ...s, originRef, seq: 1, occurredAt: 1, visibility: "indexable", bytes: Buffer.from(source) };
        },
        localTokenizer: { revision: "bytes", count: (text) => ({ upper: Buffer.byteLength(text), revision: "bytes" }) },
        localEvidenceBudget: () => {
            onBudget();
            return grant ? app.evidenceBudget(endpoint, raw, 50) : null;
        },
    });
    t.after(() => index.close());
    ok(await index.ingest({ originRef: "m1" }));
    const req = { query: "evidence", maxTokens: 4096 };
    const full = ok(await index.pack(req));
    assert.equal(JSON.parse(full.json).evidence[0].text, source);
    raw = body(2400, 600);
    const tight = await index.pack(req);
    const value = ok(tight);
    assert.ok(tight.ok && tight.incomplete);
    assert.ok(value.bytes < full.bytes);
    assert.ok(value.tokens.upper <= app.evidenceBudget(endpoint, raw, 50)!.maxTokens);
    assert.ok(ok(await index.pack({ ...req, maxTokens: 400 })).tokens.upper <= 400);
    app.run(() =>
        assert.throws(() => enforceWireBudget(endpoint, { method: "POST", body: body(5000) }), {
            code: "BUDGET_EXCEEDED",
        }),
    );
    const failure = { ok: false, code: "BUDGET_EXCEEDED", retryable: false };
    const before = reads;
    raw = body(4000);
    assert.deepEqual(await index.pack(req), failure);
    raw = body(100);
    grant = false;
    assert.deepEqual(await index.pack(req), failure);
    assert.equal(reads, before);
    grant = true;
    onRead = () => {
        raw = body(100, 100, "z");
    };
    assert.deepEqual(await index.pack(req), failure);
    assert.equal(ok(await index.search({ query: "evidence" })).length, 1);
    let measurements = 0;
    onBudget = () => {
        if (++measurements === 2) source += " changed";
    };
    assert.deepEqual(await index.pack(req), { ok: false, code: "INTEGRITY_ERROR", retryable: false });
});

test("M01 headroom uses each wire's reservation and abstains on ambiguous or unknown bounds", () => {
    for (const [wire, reservation] of [
        ["openai", { max_completion_tokens: 512 }],
        ["anthropic", { max_tokens: 512 }],
        ["responses", { max_output_tokens: 512 }],
        ["google", { generationConfig: { maxOutputTokens: 512 } }],
    ] as const) {
        const app = createContextOrchestrator([{ ...profile, wire }]);
        const request = { model: "fixture", ...reservation };
        const raw = JSON.stringify(request);
        assert.equal(app.evidenceBudget(endpoint, raw, 10)?.maxTokens, 4096 - 512 - 128 - Buffer.byteLength(raw) - 10);
        assert.equal(app.evidenceBudget(endpoint, JSON.stringify({ ...request, max_tokens: -1 }), 0), null);
        const unknown = createContextOrchestrator([{ ...profile, wire, count: () => null }]);
        assert.equal(unknown.evidenceBudget(endpoint, raw, 0), null);
    }
});

test("M01 evidence limits reject a different tokenizer, provider identity or missing host reading", async (t) => {
    const a = createContextOrchestrator([profile]);
    const b = createContextOrchestrator([profile]);
    const plans = [a.evidenceBudget(endpoint, body(1), 0)!, b.evidenceBudget(endpoint, body(1), 0)!];
    let call = 0;
    let read = () => plans[call++];
    const index = openContextIndex({
        authorize: () => ({ principalId: "p", scopeId: "a", sessionId: "s", version: 1 }),
        async readSource(s, originRef) {
            return { ...s, originRef, seq: 1, occurredAt: 1, visibility: "indexable", bytes: Buffer.from("evidence") };
        },
        localTokenizer: { revision: "bytes", count: (text) => ({ revision: "bytes", upper: Buffer.byteLength(text) }) },
        localEvidenceBudget: () => read(),
    });
    t.after(() => index.close());
    ok(await index.ingest({ originRef: "m1" }));
    const req = { query: "evidence", maxTokens: 4096 };
    const failure = { ok: false, code: "BUDGET_EXCEEDED", retryable: false };
    assert.deepEqual(await index.pack(req), failure);
    assert.equal(call, 2);
    read = () => ({ ...plans[0], tokenizer: "foreign" });
    assert.deepEqual(await index.pack(req), failure);
    read = () => {
        throw new Error("private diagnostic");
    };
    assert.deepEqual(await index.pack(req), failure);
});

for (const method of ["pack", "packBookmarks"] as const) {
    test("M01 late budget change in " + method + " rejects an equal-size replacement request", async (t) => {
        const app = createContextOrchestrator([profile]);
        let raw = body(100),
            measurements = 0;
        const index = openContextIndex({
            authorize: () => ({ principalId: "p", scopeId: "a", sessionId: "s", version: 1 }),
            async readSource(s, originRef) {
                if (measurements === 2) raw = body(100, 100, "z");
                return {
                    ...s,
                    originRef,
                    seq: 1,
                    occurredAt: 1,
                    visibility: "indexable",
                    bytes: Buffer.from("evidence"),
                };
            },
            localTokenizer: {
                revision: "bytes",
                count: (text) => ({ upper: Buffer.byteLength(text), revision: "bytes" }),
            },
            localEvidenceBudget: () => {
                measurements++;
                return app.evidenceBudget(endpoint, raw, 50);
            },
        });
        t.after(() => index.close());
        ok(await index.ingest({ originRef: "m1" }));
        const result = await index[method]({ query: "evidence", maxTokens: 4096 });
        assert.equal(raw, body(100, 100, "z"));
        assert.deepEqual(result, { ok: false, code: "BUDGET_EXCEEDED", retryable: false });
    });
}
