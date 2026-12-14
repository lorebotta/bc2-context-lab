import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { openContextIndex } from "../src/bc2/retrieval/hybrid-search.js";
function good<T>(r: { ok: true; value: T } | { ok: false; code: string }): T {
    if (!r.ok) assert.fail(r.code);
    return r.value;
}
const adaptive = { query: "database", mode: "adaptive" as const };
async function setup(t: TestContext, total = 3) {
    const grant = { principalId: "p", scopeId: "a", sessionId: "s", version: 1 };
    const acl = { deny: "", calls: 0 };
    const docs = Array.from({ length: total }, (_, i) => "DATABASE example " + i);
    const control = { rank: async (texts: readonly string[]) => texts.map((_, i) => i), text: [] as string[] };
    const idx = openContextIndex({
        authorize(action) {
            return action === acl.deny ? null : grant;
        },
        async readSource(s, originRef) {
            const seq = Number(originRef.slice(1));
            return {
                ...s,
                originRef,
                seq,
                occurredAt: seq,
                visibility: "indexable",
                bytes: Buffer.from(docs[seq - 1]),
            };
        },
        localReranker: {
            modelId: "fixture",
            revision: "one",
            minScore: 0,
            async score(query, texts, signal, scope) {
                assert.ok(Object.isFrozen(scope));
                assert.ok(Object.isFrozen(texts));
                assert.ok(signal instanceof AbortSignal);
                assert.equal(scope.scopeId, "a");
                assert.equal(query, "database");
                control.text = [...texts];
                acl.calls++;
                return control.rank(texts);
            },
        },
    });
    t.after(() => idx.close());
    for (let i = 1; i <= total; i++) good(await idx.ingest({ originRef: "m" + i }));
    return { idx, docs, acl, control };
}
test("rerank verified top 30 only, exact mode unchanged, threshold abstains and ties preserve fusion", async (t) => {
    const { idx, control, acl } = await setup(t, 40);
    const baseline = good(await idx.search({ query: "database" }));
    assert.equal(acl.calls, 0);
    const hits = good(await idx.search(adaptive));
    assert.equal(hits.length, 20);
    assert.equal(control.text.length, 30);
    assert.equal(acl.calls, 1);
    const first = good(await idx.load({ ref: hits[0].ref }));
    assert.equal(Buffer.from(first.bytes).toString(), control.text[29]);
    control.rank = async (texts) => texts.map(() => 1);
    assert.deepEqual(good(await idx.search(adaptive)), baseline);
    control.rank = async (texts) => texts.map(() => -1);
    assert.deepEqual(await idx.search(adaptive), { ok: false, code: "NO_MATCH", retryable: false });
});
test("no call on a single candidate or forbidden source; membership revoked in a model callback is terminal", async (t) => {
    const one = await setup(t, 1);
    good(await one.idx.search(adaptive));
    assert.equal(one.acl.calls, 0);
    const { idx, acl, docs, control } = await setup(t);
    acl.deny = "rerank";
    assert.deepEqual(await idx.search(adaptive), { ok: false, code: "SCOPE_DENIED", retryable: false });
    assert.equal(acl.calls, 0);
    acl.deny = "";
    control.rank = async (texts) => {
        acl.deny = "rerank";
        return texts.map(() => 1);
    };
    assert.deepEqual(await idx.search(adaptive), { ok: false, code: "SCOPE_DENIED", retryable: false });
    assert.equal(acl.calls, 1);
    acl.deny = "";
    docs[1] = "DATABASE password=SECRET_CANARY_001";
    assert.deepEqual(await idx.search(adaptive), { ok: false, code: "SCOPE_DENIED", retryable: false });
    assert.equal(acl.calls, 1);
});
test("reranker cannot substitute a source, alter eligibility or publish after cancellation", async (t) => {
    const { idx, docs, control } = await setup(t);
    const saved = docs[0];
    control.rank = async (texts) => {
        docs[0] = "tampered";
        return texts.map(() => 1);
    };
    assert.deepEqual(await idx.search(adaptive), { ok: false, code: "INTEGRITY_ERROR", retryable: false });
    docs[0] = saved;
    const ctrl = new AbortController();
    control.rank = async (texts) => {
        ctrl.abort();
        return texts.map(() => 1);
    };
    assert.deepEqual(await idx.search(adaptive, ctrl.signal), { ok: false, code: "CANCELLED", retryable: false });
});
test("invalid outputs and nonresponsive rankers fall back to verified fusion with bounded concurrent work", async (t) => {
    const { idx, acl, control } = await setup(t);
    const original = good(await idx.search({ query: "database" }));
    for (const values of [[1], [NaN, 1, 1], [9, 9, Infinity]]) {
        control.rank = async () => values;
        const result = await idx.search(adaptive);
        assert.deepEqual(good(result), original);
        assert.ok("degraded" in result);
        assert.deepEqual(result.degraded, ["INDEX_DEGRADED"]);
    }
    control.rank = async () => new Promise(() => {});
    const before = acl.calls;
    const outputs = await Promise.all([idx.search(adaptive), idx.search(adaptive), idx.search(adaptive)]);
    for (const reply of outputs) assert.deepEqual(good(reply), original);
    assert.equal(acl.calls - before, 2);
});
test("verified literal evidence has priority over model scores and duplicate sources are scored once", async (t) => {
    const docs = ["DATABASE entry", "database entry", "DATABASE entry"];
    let pairs = 0;
    const index = openContextIndex({
        authorize() {
            return { principalId: "p", scopeId: "a", sessionId: "s", version: 1 };
        },
        async readSource(s, originRef) {
            const seq = Number(originRef.slice(1));
            return {
                ...s,
                originRef,
                seq,
                occurredAt: seq,
                visibility: "indexable",
                bytes: Buffer.from(docs[seq - 1]),
            };
        },
        localReranker: {
            modelId: "fixture",
            revision: "one",
            minScore: 0,
            async score(query, texts) {
                pairs = texts.length;
                return texts.map((text) => (text.startsWith("DATABASE") ? 100 : 1));
            },
        },
    });
    t.after(() => index.close());
    for (let i = 1; i <= 3; i++) good(await index.ingest({ originRef: "m" + i }));
    const list = good(await index.search(adaptive));
    assert.equal(list.length, 2);
    assert.equal(pairs, 2);
    const first = good(await index.load({ ref: list[0].ref }));
    assert.equal(Buffer.from(first.bytes).toString(), "database entry");
});
test("encoders and rerankers share a two-call ceiling per index", async (t) => {
    let submitted = 0,
        release!: () => void;
    const started = new Promise<void>((resolve) => {
        release = resolve;
    });
    const index = openContextIndex({
        authorize() {
            return { principalId: "p", scopeId: "a", sessionId: "s", version: 1 };
        },
        async readSource(s, originRef) {
            const seq = Number(originRef.slice(1));
            return {
                ...s,
                originRef,
                seq,
                occurredAt: seq,
                visibility: "indexable",
                bytes: Buffer.from("database entry " + seq),
            };
        },
        localEmbedding: {
            modelId: "fixture",
            revision: "one",
            preprocess: "raw",
            dimension: 2,
            minCosine: 0.8,
            async embed() {
                if (++submitted === 2) release();
                return new Promise<readonly Float32Array[]>(() => {});
            },
        },
        localReranker: {
            modelId: "fixture",
            revision: "one",
            minScore: 0,
            async score(query, texts) {
                submitted++;
                return texts.map(() => 1);
            },
        },
    });
    t.after(() => index.close());
    for (let i = 1; i <= 2; i++) good(await index.ingest({ originRef: "m" + i }));
    const a = index.vectorize({ originRef: "m1" }),
        b = index.vectorize({ originRef: "m2" });
    await started;
    const fallback = await index.search(adaptive);
    assert.equal(good(fallback).length, 2);
    assert.ok("degraded" in fallback);
    assert.equal(submitted, 2);
    await Promise.all([a, b]);
});
