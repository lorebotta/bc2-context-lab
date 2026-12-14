import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openContextIndex } from "../src/index.js";
import type { ContextHost } from "../src/bc2/security/scope-isolation.js";

function ok<T>(x: { ok: true; value: T } | { ok: false; code: string }) {
    if (!x.ok) assert.fail(x.code);
    return x.value;
}
function denied(result: unknown, code: string) {
    assert.deepEqual(result, { ok: false, code, retryable: code === "STALE_REVISION" });
}
async function fixture(
    t: TestContext,
    enabled = true,
    texts = [
        "x".repeat(4094) + "db::open() α",
        "db::open() again",
        "ADR legacy",
        "db::open() ADR legacy",
        "- raw\n- list",
    ],
) {
    const grant = { principalId: "p", scopeId: "repo", sessionId: "s", version: 1 };
    const state = {
        deny: "",
        reads: 0,
        cap: 65536,
        measure: () => {},
        onRead: () => {},
        pins: [] as string[],
    };
    const deployment = Symbol();
    const host: ContextHost = {
        localQueryPlanning: enabled,
        localAggregation: enabled,
        confirmForget: () => true,
        authorize: (action) => (state.deny === action ? null : grant),
        pinnedRefs: () => state.pins,
        async readSource(s, originRef) {
            ++state.reads;
            state.onRead();
            const seq = Number(originRef.slice(1));
            return {
                ...s,
                originRef,
                seq,
                occurredAt: 99,
                visibility: "indexable",
                bytes: Buffer.from(texts[seq - 1]),
            };
        },
        localTokenizer: {
            revision: "bytes",
            count(text) {
                state.measure();
                return { revision: "bytes", upper: Buffer.byteLength(text) };
            },
        },
        localEvidenceBudget: () => ({ deployment, request: "a".repeat(64), tokenizer: "bytes", maxTokens: state.cap }),
    };
    const index = openContextIndex(host);
    t.after(() => index.close());
    for (const i of texts.keys()) ok(await index.ingest({ originRef: "x" + (i + 1) }));
    const req = { revision: texts.length, query: "db::open()", maxTokens: 65536 };
    return { index, state, req, texts };
}
test("M08 literal fast path stays exact, with one search and byte-checked M15 bookmarks across a chunk join", async (t) => {
    const { index, req, texts, state } = await fixture(t);
    const before = state.reads;
    const value = ok(await index.planSearch(req));
    const data = JSON.parse(value.json);
    assert.equal(ok(index.status()).searches, 1);
    assert.equal(data.authority, "data");
    assert.equal(data.revision, 5);
    assert.equal(data.modelCalls, 0);
    assert.equal(data.steps.length, 1);
    assert.equal(data.steps[0].intent, "code");
    assert.deepEqual(data.steps[0].lines, [1]);
    assert.equal(data.steps[0].status, "matched");
    assert.equal(value.bytes, value.tokens.upper);
    assert.equal(state.reads - before, 6);
    const hits = data.steps[0].matches;
    assert.deepEqual(hits.map((m: { seq: number }) => m.seq).sort(), [1, 2, 4]);
    for (const hit of hits) {
        assert.equal(hit.sha256, createHash("sha256").update(req.query).digest("hex"));
        assert.equal(
            Buffer.from(ok(await index.loadBookmark({ revision: req.revision, ref: hit.ref })).bytes).toString(),
            req.query,
        );
        assert.equal(
            Buffer.from(texts[hit.seq - 1])
                .subarray(hit.startByte, hit.endByte)
                .toString(),
            req.query,
        );
    }
    assert.equal(hits.find((m: { seq: number }) => m.seq === 1).startByte, 4094);
    denied(await index.planSearch({ ...req, query: "DB::OPEN()" }), "NO_MATCH");
    const direct = ok(await index.planSearch({ ...req, query: "- raw\n- list" }));
    assert.equal(JSON.parse(direct.json).steps.length, 1);
});

test("M08 explicit lists deduplicate work, share one global result cap and preserve missing steps", async (t) => {
    const { index, req } = await fixture(t);
    const query = "- db::open()\r\n- ADR legacy\r\n- db::open()";
    const ask = { ...req, query, format: "list" as const, limit: 2 };
    const result = await index.planSearch(ask);
    const data = JSON.parse(ok(result).json);
    assert.equal(ok(index.status()).searches, 2);
    assert.deepEqual(
        data.steps.map((s: { lines: number[] }) => s.lines),
        [[1, 3], [2]],
    );
    assert.deepEqual(
        data.steps.map((s: { matches: unknown[] }) => s.matches.length),
        [1, 1],
    );
    assert.ok(result.ok && result.incomplete);
    assert.ok(data.steps.every((s: { status: string }) => s.status === "truncated"));
    const mixed = await index.planSearch({ ...ask, query: "- db::open()\n- absent\n- ADR legacy", limit: 20 });
    const v = ok(mixed);
    assert.ok(mixed.ok && mixed.incomplete);
    assert.deepEqual(
        JSON.parse(v.json).steps.map((s: { status: string }) => s.status),
        ["matched", "missing", "matched"],
    );
    assert.equal(ok(index.status()).searches, 5);
    assert.doesNotMatch(v.json, /absent|originRef|scopeId|principalId/);
    denied(await index.planSearch({ ...ask, query: "- nothing\n- absent" }), "NO_MATCH");
    denied(await index.planSearch({ ...ask, maxTokens: 20 }), "BUDGET_EXCEEDED");
    denied(await index.planSearch({ ...ask, maxBytes: 20 }), "BUDGET_EXCEEDED");
});
test("M08 limits, malformed plans, grants and secrets reject before the first search or host read", async (t) => {
    const off = await fixture(t, false);
    denied(await off.index.planSearch(off.req), "SCOPE_DENIED");
    const { index, req, state } = await fixture(t);
    const before = state.reads;
    for (const action of ["plan", "search", "load", "pack", "bookmark"]) {
        state.deny = action;
        denied(await index.planSearch(req), "SCOPE_DENIED");
    }
    state.deny = "";
    const list = { ...req, format: "list" as const };
    denied(await index.planSearch({ ...list, query: "- one\n- two\n- three\n- four" }), "BUDGET_EXCEEDED");
    denied(await index.planSearch({ ...list, query: "- one\n- api_key=synthetic-test-secret" }), "SCOPE_DENIED");
    denied(await index.planSearch({ ...list, query: "- one\nplain" }), "SCOPE_DENIED");
    denied(await index.planSearch({ ...list, query: "- one\n- " }), "SCOPE_DENIED");
    for (const limit of [0, 1.5, 21, Infinity]) denied(await index.planSearch({ ...req, limit }), "BUDGET_EXCEEDED");
    const forged = { ...req, scope: "another", model: "network" };
    denied(await index.planSearch(forged), "SCOPE_DENIED");
    denied(await index.planSearch({ ...req, revision: 0 }), "STALE_REVISION");
    denied(await index.planSearch(req, AbortSignal.abort()), "CANCELLED");
    state.pins = ["x1"];
    denied(await index.planSearch(req), "SCOPE_DENIED");
    assert.equal(ok(index.status()).searches, 0);
    assert.equal(state.reads, before);
});

test("M15 rechecks complete underlying sources and shared budget across planned lookups", async (t) => {
    for (const code of ["CANCELLED", "INTEGRITY_ERROR", "BUDGET_EXCEEDED", "SCOPE_DENIED"]) {
        const { index, req, state, texts } = await fixture(t);
        const controller = new AbortController();
        const before = state.reads;
        state.measure = () => {
            if (code === "CANCELLED") controller.abort();
            if (code === "INTEGRITY_ERROR") texts[0] += " hidden change";
            if (code === "SCOPE_DENIED") state.deny = "plan";
        };
        state.onRead = () => {
            if (code === "BUDGET_EXCEEDED" && state.reads === before + 8) state.cap = 1;
        };
        denied(
            await index.planSearch({ ...req, format: "list", query: "- db::open()\n- ADR legacy" }, controller.signal),
            code,
        );
    }
});

test("M08 bounded round-robin gives distinct clauses a turn, admits at most 20 matches and avoids duplicate reads", async (t) => {
    const groups = ["Alpha", "Beta", "Gamma"];
    const texts = Array.from({ length: 165 }, (_, i) => groups[i % 3] + " " + i);
    const { index, req, state } = await fixture(t, true, texts);
    const ask = { ...req, query: "- Alpha\n- Beta\n- Gamma", format: "list" as const };
    const before = state.reads;
    const result = await index.planSearch(ask);
    const first = ok(result);
    assert.ok(result.ok && result.incomplete);
    assert.deepEqual(
        JSON.parse(first.json).steps.map((s: { matches: unknown[] }) => s.matches.length),
        [7, 7, 6],
    );
    assert.equal(state.reads - before, 40);
    assert.equal(ok(index.status()).searches, 3);
    assert.deepEqual(ok(await index.planSearch(ask)), first);
    const small = ok(await index.planSearch({ ...ask, limit: 1 }));
    assert.deepEqual(
        JSON.parse(small.json).steps.map((s: { matches: unknown[] }) => s.matches.length),
        [1, 0, 0],
    );
    const one = await fixture(t, true, ["Alpha Beta Gamma Alpha"]);
    const start = one.state.reads;
    const shared = ok(await one.index.planSearch({ ...ask, revision: 1 }));
    assert.equal(one.state.reads - start, 2);
    assert.deepEqual(
        JSON.parse(shared.json).steps.map((s: { matches: { startByte: number }[] }) => s.matches[0].startByte),
        [0, 6, 11],
    );
});

const work = { maxEvents: 64, maxReadBytes: 1048576 };
test("M09 counts events beyond the candidate cutoff, including overlaps only once per union", async (t) => {
    const texts = Array.from({ length: 64 }, (_, i) => (i === 63 ? "neither" : "αα αα" + (i % 2 ? " β" : "")));
    const { index, req, state } = await fixture(t, true, texts);
    const before = state.reads;
    const ask = { ...req, ...work, format: "list" as const, query: "- αα\n- β\n- αα" };
    const value = ok(await index.aggregate(ask));
    const data = JSON.parse(value.json);
    assert.deepEqual(data.counts, { perStep: [63, 31], any: 63, all: 31 });
    assert.deepEqual(data.lines, [[1, 3], [2]]);
    assert.equal(data.status, "exact");
    assert.equal(data.modelCalls, 0);
    assert.equal(data.nodes, 7);
    assert.equal(data.covered, 64);
    assert.equal(data.readBytes, 2 * Buffer.byteLength(texts.join("")));
    assert.equal(state.reads - before, 128);
    assert.equal(data.leaves.length, 4);
    assert.equal(value.bytes, value.tokens.upper);
    assert.deepEqual(
        data.leaves.flatMap((l: { events: { seq: number }[] }) => l.events.map((e) => e.seq)),
        texts.map((_, i) => i + 1),
    );
    const bookmark = data.leaves[0].events[1].matches[1];
    assert.equal(
        Buffer.from(ok(await index.loadBookmark({ revision: req.revision, ref: bookmark.ref })).bytes).toString(),
        "β",
    );
    assert.deepEqual(ok(await index.aggregate(ask)), value);
});

test("M09 reports a lower bound with the first omitted seq under each shared cap", async (t) => {
    const { index, req, state } = await fixture(t, true, Array(75).fill("yes"));
    for (const [maxEvents, maxReadBytes, covered, reason] of [
        [64, 1024, 64, "events"],
        [4, 1024, 4, "events"],
        [64, 13, 2, "readBytes"],
        [64, 5, 0, "readBytes"],
    ] as const) {
        const before = state.reads;
        const result = await index.aggregate({ ...req, maxEvents, maxReadBytes, query: "yes" });
        const data = JSON.parse(ok(result).json);
        assert.ok(result.ok && result.incomplete);
        assert.equal(data.status, "partial");
        assert.equal(data.reason, reason);
        assert.equal(data.counts.any, covered);
        assert.equal(data.nextSeq, covered + 1);
        assert.equal(state.reads - before, 2 * covered);
    }
    const result = await index.aggregate({ ...req, ...work, query: "yes", maxTokens: 2200 });
    const data = JSON.parse(ok(result).json);
    assert.ok(result.ok && result.incomplete);
    assert.equal(data.reason, "output");
    assert.ok(data.covered > 0 && data.covered < 64);
    assert.equal(data.nextSeq, data.covered + 1);
    assert.equal(data.counts.any, data.covered);
    assert.ok(ok(result).tokens.upper <= 2200);
});

test("M09 excludes forgotten events and validates negative evidence, even for zero matches", async (t) => {
    const { index, req, texts, state } = await fixture(t, true, ["one", "two", "three"]);
    ok(index.forget(ok(index.previewForget({ originRef: "x2" }))));
    const ask = { ...req, ...work, revision: 4, query: "two" };
    const data = JSON.parse(ok(await index.aggregate(ask)).json);
    assert.equal(data.status, "exact");
    assert.equal(data.covered, 2);
    assert.equal(data.counts.any, 0);
    state.measure = () => {
        texts[2] = "two";
    };
    denied(await index.aggregate(ask), "INTEGRITY_ERROR");
    state.measure = () => {};
    denied(await index.aggregate(ask), "INTEGRITY_ERROR");
});

test("M09 requires a separate grant, rechecks it, stops on cancellation and rejects stale budgets", async (t) => {
    const off = await fixture(t, false);
    denied(await off.index.aggregate({ ...off.req, ...work }), "SCOPE_DENIED");
    for (const action of ["aggregate", "plan", "load", "search", "bookmark", "pack"]) {
        const { index, state, req } = await fixture(t);
        const before = state.reads;
        state.deny = action;
        denied(await index.aggregate({ ...req, ...work }), "SCOPE_DENIED");
        assert.equal(state.reads, before);
        state.deny = "";
        state.onRead = () => {
            state.deny = action;
        };
        denied(await index.aggregate({ ...req, ...work }), "SCOPE_DENIED");
        assert.equal(state.reads, before + 1);
    }
    for (const code of ["CANCELLED", "BUDGET_EXCEEDED", "SCOPE_DENIED", "STALE_REVISION"]) {
        const { index, state, req } = await fixture(t);
        const controller = new AbortController();
        const before = state.reads;
        state.onRead = () => {
            if (code === "CANCELLED") controller.abort();
            if (state.reads === before + 10) {
                if (code === "BUDGET_EXCEEDED") state.cap = 1;
                if (code === "SCOPE_DENIED") state.pins = ["x1"];
                if (code === "STALE_REVISION") ok(index.forget(ok(index.previewForget({ originRef: "x3" }))));
            }
        };
        denied(await index.aggregate({ ...req, ...work }, controller.signal), code);
    }
});

test("M09 every prefix and every split boundary agree with independent event filters", async (t) => {
    const groups = ["Alpha", "Alpha Beta", "Beta", "Gamma Beta", "Alpha Beta Gamma", "none"];
    const terms = ["Alpha", "Beta", "Gamma"];
    const query = terms.map((s) => "- " + s).join("\n");
    const texts = Array.from({ length: 64 }, (_, i) => groups[i % groups.length]);
    const { index, req } = await fixture(t, true, texts);
    const ask = { ...req, ...work, query, format: "list" as const };
    for (let n = 1; n <= 64; n++) {
        const events = texts.slice(0, n);
        const data = JSON.parse(ok(await index.aggregate({ ...ask, maxEvents: n })).json);
        assert.equal(data.status, n === 64 ? "exact" : "partial");
        assert.ok(data.nodes <= 7);
        assert.deepEqual(data.counts, {
            perStep: terms.map((s) => events.filter((e) => e.includes(s)).length),
            any: events.filter((e) => terms.some((s) => e.includes(s))).length,
            all: events.filter((e) => terms.every((s) => e.includes(s))).length,
        });
    }
    const empty = await fixture(t, true, []);
    const data = JSON.parse(ok(await empty.index.aggregate({ ...ask, revision: 0 })).json);
    assert.deepEqual(data.counts, { perStep: [0, 0, 0], any: 0, all: 0 });
    assert.equal(data.nodes, 0);
    assert.equal(data.status, "exact");
});
test("M09 rejects oversized tasks before reads and stops if even coverage metadata cannot fit", async (t) => {
    const { index, req, state } = await fixture(t);
    const ask = { ...req, ...work };
    const before = state.reads;
    for (const delta of [
        { maxEvents: 65 },
        { maxEvents: 0 },
        { maxReadBytes: 0 },
        { maxReadBytes: 8388609 },
        { maxEvents: 1.2 },
        { maxTokens: 65537 },
    ])
        denied(await index.aggregate({ ...ask, ...delta }), "BUDGET_EXCEEDED");
    denied(await index.aggregate({ ...ask, revision: 0 }), "STALE_REVISION");
    denied(await index.aggregate({ ...ask, ...{ limit: 3 } }), "SCOPE_DENIED");
    assert.equal(state.reads, before);
    denied(await index.aggregate({ ...ask, maxBytes: 1 }), "BUDGET_EXCEEDED");
    denied(await index.aggregate({ ...ask, maxTokens: 1 }), "BUDGET_EXCEEDED");
});
