import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openContextIndex } from "../src/index.js";
import type { ContextHost } from "../src/bc2/security/scope-isolation.js";

function ok<T>(x: { ok: true; value: T } | { ok: false; code: string }) {
    if (!x.ok) assert.fail(x.code);
    return x.value;
}
const enabled = { ttlMs: 60000, maxBytes: 16 * 1024 * 1024 };
const ask = (query: string) => ({ query, mode: "adaptive" as const });
async function fixture(t: TestContext, texts: string[], localLiteralCache?: typeof enabled) {
    const scope = { principalId: "p", scopeId: "repo", sessionId: "s", version: 1 };
    const state = { denied: "", reads: 0, onRead: () => {} };
    const host: ContextHost = {
        authorize: (action) => (state.denied === action ? null : scope),
        confirmForget: () => true,
        localLiteralCache,
        localTokenizer: { revision: "bytes", count: (text) => ({ upper: Buffer.byteLength(text), revision: "bytes" }) },
        async readSource(s, originRef) {
            const seq = Number(originRef.slice(1));
            state.reads++;
            state.onRead();
            return {
                ...s,
                originRef,
                seq,
                occurredAt: 99,
                visibility: "indexable",
                bytes: Buffer.from(texts[seq - 1]),
            };
        },
    };
    const index = openContextIndex(host);
    t.after(() => index.close());
    async function add(seq: number) {
        return ok(await index.ingest({ originRef: "x" + seq }));
    }
    for (const i of texts.keys()) await add(i + 1);
    const stats = () => ok(index.status()).literalCache;
    return { index, state, add, stats };
}

test("M02 packed literals preserve SQLite order, boundaries and receipt bytes on cold and warm lookup", async (t) => {
    const texts = [
        "firstEND",
        "START",
        "a".repeat(4095) + "αβ漢",
        "x".repeat(4092) + "ab🙂cd",
        "alpha::beta suffix",
        "alpha::beta alpha::beta",
        "e\u0301 é",
        'quote "inside"',
        ...Array.from({ length: 84 }, (_, i) => "many::hits " + i),
    ];
    const base = await fixture(t, texts),
        cached = await fixture(t, texts, enabled);
    assert.equal(base.stats(), undefined);
    assert.equal(cached.stats()?.bytes, 0);
    const queries = [
        "ENDSTART",
        "firstEND",
        "aαβ",
        "ab🙂cd",
        "🙂cd",
        "α",
        "漢",
        "e\u0301",
        "é",
        '"inside"',
        "alpha::beta",
        "ALPHA::BETA",
        "many::hits",
        "missing",
        "many",
        "x".repeat(512),
    ];
    for (const query of queries) {
        const original = await base.index.search(ask(query));
        for (let i = 0; i < 2; i++) assert.deepEqual(await cached.index.search(ask(query)), original);
    }
    assert.equal(cached.stats()?.builds, 1);
    assert.equal(cached.stats()?.hits, queries.length * 2 - 1);
    const pack = { ...ask("many::hits"), maxTokens: 65536 };
    assert.deepEqual(await cached.index.packBookmarks(pack), await base.index.packBookmarks(pack));
    assert.deepEqual(await cached.index.pack(pack), await base.index.pack(pack));
    assert.equal(cached.stats()?.hits, queries.length * 2 + 1);
});
test("M02 invalidation on append, forget, grant loss, mutation and cancellation", async (t) => {
    const texts = ["a::b", "other"];
    const { index, stats, state, add } = await fixture(t, texts, enabled);
    const request = ask("a::b");
    assert.equal(ok(await index.search(request)).length, 1);
    assert.ok(stats()!.bytes > 0);
    texts.push("second a::b");
    await add(3);
    assert.equal(stats()?.bytes, 0);
    assert.equal(ok(await index.search(request)).length, 2);
    ok(index.forget(ok(index.previewForget({ originRef: "x1" }))));
    assert.equal(stats()?.bytes, 0);
    assert.equal(ok(await index.search(request)).length, 1);
    for (const action of ["cache", "search", "load"]) {
        state.onRead = () => {
            state.denied = action;
        };
        assert.deepEqual(await index.search(request), { ok: false, code: "SCOPE_DENIED", retryable: false });
        state.onRead = () => {};
        state.denied = "";
        assert.equal(stats()?.bytes, 0);
        ok(await index.search(request));
    }
    const controller = new AbortController();
    state.onRead = () => controller.abort();
    assert.deepEqual(await index.search(request, controller.signal), {
        ok: false,
        code: "CANCELLED",
        retryable: false,
    });
    assert.equal(stats()?.bytes, 0);
    state.onRead = () => {};
    ok(await index.search(request));
    texts[2] += "changed";
    assert.deepEqual(await index.search(request), { ok: false, code: "INTEGRITY_ERROR", retryable: false });
    assert.equal(stats()?.bytes, 0);
});
test("M02 TTL, byte cap and handle isolation bound literal retention", async (t) => {
    const texts = ["Aa::Bb", "Cc::Dd"];
    const a = await fixture(t, texts, { ...enabled, ttlMs: 10 });
    const b = await fixture(t, ["not here"], enabled);
    const small = await fixture(t, texts, { ...enabled, maxBytes: 4 });
    const input = ask("Aa::Bb");
    const result = await a.index.search(input);
    assert.equal(ok(result).length, 1);
    assert.ok(a.stats()!.bytes > 0);
    await delay(35);
    assert.equal(a.stats()?.bytes, 0);
    assert.equal(b.stats()?.bytes, 0);
    assert.deepEqual(await b.index.search(input), { ok: false, code: "NO_MATCH", retryable: false });
    assert.deepEqual(await small.index.search(input), result);
    assert.equal(small.stats()?.bytes, 0);
    assert.equal(small.stats()?.fallbacks, 1);
    assert.doesNotMatch(JSON.stringify(small.stats()), /Aa|Bb|repo/);
});
test("M02 denied cache never reads sources and does not change ordinary phrase search", async (t) => {
    const { index, state } = await fixture(t, ["private"], enabled);
    const before = state.reads;
    state.denied = "cache";
    assert.deepEqual(await index.search(ask("private")), { ok: false, code: "SCOPE_DENIED", retryable: false });
    assert.equal(state.reads, before);
    assert.equal(ok(await index.search({ query: "private" })).length, 1);
    for (const limits of [
        { maxBytes: 0, ttlMs: 1 },
        { maxBytes: 1, ttlMs: 60001 },
        { maxBytes: 16777217, ttlMs: 100 },
    ]) {
        await assert.rejects(fixture(t, [], limits), /SCOPE_DENIED/);
    }
});

test("M02 byte-identical duplicates stay deduplicated in both search paths", async (t) => {
    const same = ["a::b", "a::b"];
    for (const options of [undefined, enabled]) {
        const { index } = await fixture(t, same, options);
        assert.equal(ok(await index.search(ask("a::b"))).length, 1);
    }
});
test("M02 exact cache limit covers UTF-8 bytes, separators, offsets and digests", async (t) => {
    const texts = ["aαb", "𐐀abc"];
    const bytes = Buffer.byteLength(texts.join("")) + 37 * texts.length;
    for (const delta of [-1, 0, 1]) {
        const { index, stats } = await fixture(t, texts, { ...enabled, maxBytes: bytes + delta });
        ok(await index.search(ask("aαb")));
        assert.equal(stats()?.bytes, delta < 0 ? 0 : bytes);
    }
});

test("M02 R03 rechecks every active grant before a miss can cross the async boundary", async (t) => {
    const { index, stats, state } = await fixture(t, ["present"], enabled);
    const reads = state.reads;
    for (const action of ["search", "cache", "load", "pack", "bookmark"]) {
        const q = ask("not::there");
        const pending =
            action === "pack"
                ? index.pack({ ...q, maxTokens: 400 })
                : action === "bookmark"
                  ? index.packBookmarks({ ...q, maxTokens: 400 })
                  : index.search(q);
        state.denied = action;
        assert.deepEqual(await pending, { ok: false, code: "SCOPE_DENIED", retryable: false }, action);
        state.denied = "";
        assert.equal(stats()?.bytes, 0);
    }
    assert.equal(state.reads, reads);
});
test("M02 R03 cancellation and a committed deletion invalidate a pending miss", async (t) => {
    const { index, stats } = await fixture(t, ["present"], enabled);
    const controller = new AbortController();
    const first = index.search(ask("absent"), controller.signal);
    controller.abort();
    assert.deepEqual(await first, { ok: false, code: "CANCELLED", retryable: false });
    assert.equal(stats()?.bytes, 0);
    const preview = ok(index.previewForget({ originRef: "x1" }));
    const next = index.search(ask("absent"));
    ok(index.forget(preview));
    assert.deepEqual(await next, { ok: false, code: "STALE_REVISION", retryable: true });
    assert.equal(stats()?.bytes, 0);
    assert.deepEqual(await index.search(ask("present")), { ok: false, code: "NO_MATCH", retryable: false });
});
test("M02 R03 missing unmetered source page rechecks permission before delivery", async (t) => {
    const { index, state } = await fixture(t, ["present"]);
    const pending = index.load({ ref: "a".repeat(64) });
    state.denied = "load";
    assert.deepEqual(await pending, { ok: false, code: "SCOPE_DENIED", retryable: false });
    state.denied = "";
    assert.deepEqual(await index.load({ ref: "a".repeat(64) }), { ok: false, code: "SOURCE_GONE", retryable: false });
});
