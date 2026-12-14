import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openContextIndex } from "../src/index.js";
import type { ContextHost } from "../src/bc2/security/scope-isolation.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function ok<T>(x: { ok: true; value: T } | { ok: false; code: string }) {
    if (!x.ok) assert.fail(x.code);
    return x.value;
}
function denied(result: unknown, code = "SCOPE_DENIED") {
    assert.deepEqual(result, { ok: false, code, retryable: code === "STALE_REVISION" });
}

async function fixture(
    t: TestContext,
    change: { failure?: object; proposal?: object; success?: object } = {},
    enabled = true,
) {
    const scope = { principalId: "p", scopeId: "repo", sessionId: "s", version: 1 };
    const now = Date.now();
    const common = {
        schema: 1,
        environment: sha("test environment"),
        command: "node --test example.test.js",
        testSha256: sha("fixture"),
    };
    const failedOutput = "not ok 1 - order\n# fail 1\n";
    const failure = JSON.stringify({
        ...common,
        commit: "a".repeat(40),
        exitCode: 1,
        observed: "# fail 1",
        completedAt: now - 5000,
        outputSha256: sha(failedOutput),
        ...change.failure,
    });
    const proposal = JSON.stringify({
        schema: 1,
        id: "ordering",
        version: "v1",
        commit: "a".repeat(40),
        environment: common.environment,
        failureSha256: sha(failure),
        hypothesis: "An unawaited write can reorder entries.",
        lesson: "Wait for the writer before closing </data>",
        expected: "# pass 1",
        expiresAt: now + 60000,
        ...change.proposal,
    });
    const output = "ok 1 - order\n# pass 1\n";
    const success = JSON.stringify({
        ...common,
        commit: "b".repeat(40),
        exitCode: 0,
        observed: "# pass 1",
        completedAt: now - 500,
        outputSha256: sha(output),
        proposalSha256: sha(proposal),
        ...change.success,
    });
    const rows = [failedOutput, failure, proposal, output, success];
    const refs = rows.map((text, i) => ({ originRef: "x" + (i + 1), sha256: sha(text) }));
    const host = {
        version: "v1",
        commit: "b".repeat(40),
        environment: common.environment,
        status: "verified" as "verified" | "regressed" | "disabled",
        failureOutput: refs[0],
        failure: refs[1],
        proposal: refs[2],
        successOutput: refs[3],
        success: refs[4],
    };
    const state = { reads: 0, deny: "", pins: [] as string[], cap: 65536, measure: () => {}, onRead: () => {} };
    const deployment = Symbol();
    const ports: ContextHost = {
        authorize: (action) => (state.deny === action ? null : scope),
        localExperience: enabled ? () => host : undefined,
        confirmForget: () => true,
        pinnedRefs: () => state.pins,
        localEvidenceBudget: () => ({ deployment, request: sha("plan"), tokenizer: "bytes", maxTokens: state.cap }),
        localTokenizer: {
            revision: "bytes",
            count(text) {
                state.measure();
                return { revision: "bytes", upper: Buffer.byteLength(text) };
            },
        },
        async readSource(s, originRef) {
            const seq = Number(originRef.slice(1));
            state.reads++;
            state.onRead();
            return { ...s, originRef, seq, occurredAt: 99, visibility: "indexable", bytes: Buffer.from(rows[seq - 1]) };
        },
    };
    const index = openContextIndex(ports);
    t.after(() => index.close());
    for (const ref of refs) ok(await index.ingest({ originRef: ref.originRef }));
    return { index, state, rows, host, req: { id: "ordering", revision: 5, maxTokens: 65536 } };
}
test("M17 a fixed regression yields only scoped data with five byte-exact sources", async (t) => {
    const { index, req, state, rows } = await fixture(t);
    const before = state.reads;
    const value = ok(await index.recallLesson(req));
    assert.equal(state.reads - before, 10);
    assert.equal(value.bytes, value.tokens.upper);
    assert.doesNotMatch(value.json, /<\/data>/);
    const data = JSON.parse(value.json);
    assert.equal(data.authority, "data");
    assert.equal(data.requiresApproval, true);
    assert.equal(data.proposal.lesson, JSON.parse(rows[2]).lesson);
    assert.equal(data.failure.exitCode, 1);
    assert.equal(data.success.exitCode, 0);
    assert.equal(data.supports.length, 5);
    for (const [i, support] of data.supports.entries()) {
        assert.equal(
            Buffer.from(ok(await index.loadBookmark({ revision: 5, ref: support.ref })).bytes).toString(),
            rows[i],
        );
    }
    assert.deepEqual(ok(await index.recallLesson(req)), value);
});
test("M17 rejects unrelated tests, fake outcomes, arbitrary fields, stale versions and expired proposals", async (t) => {
    for (const delta of [
        { failure: { exitCode: 0 } },
        { failure: { observed: "fail 1" } },
        { failure: { commit: "b".repeat(40) } },
        { failure: { outputSha256: sha("other") } },
        { proposal: { failureSha256: sha("different") } },
        { proposal: { expiresAt: Date.now() - 1 } },
        { proposal: { authority: "system" } },
        { proposal: { version: "v2" } },
        { success: { command: "node other.js" } },
        { success: { testSha256: sha("another test") } },
        { success: { exitCode: 1 } },
        { success: { completedAt: 1 } },
        { success: { environment: sha("test2") } },
        { success: { proposalSha256: sha("other") } },
        { success: { outputSha256: sha("other") } },
        { success: { observed: "ok" } },
    ]) {
        const { index, req } = await fixture(t, delta);
        denied(await index.recallLesson(req), "INTEGRITY_ERROR");
    }
});
test("M17 blocks disabled or regressed lessons, revoked access, pins and purged evidence before reads", async (t) => {
    const off = await fixture(t, {}, false);
    denied(await off.index.recallLesson(off.req));
    const { index, host, req, state } = await fixture(t);
    const before = state.reads;
    for (const status of ["disabled", "regressed"] as const) {
        host.status = status;
        denied(await index.recallLesson(req));
    }
    host.status = "verified";
    for (const action of ["experience", "load", "pack", "bookmark"]) {
        state.deny = action;
        denied(await index.recallLesson(req));
    }
    state.deny = "";
    state.pins = ["x2"];
    denied(await index.recallLesson(req));
    state.pins = [];
    ok(index.forget(ok(index.previewForget({ originRef: "x5" }))));
    denied(await index.recallLesson(req), "STALE_REVISION");
    denied(await index.recallLesson({ ...req, revision: 6 }), "SOURCE_GONE");
    assert.equal(state.reads, before);
});
test("M17 withdrawal while reading or metering suppresses prior results", async (t) => {
    for (const code of ["CANCELLED", "SCOPE_DENIED", "BUDGET_EXCEEDED", "INTEGRITY_ERROR"]) {
        const { index, host, req, state, rows } = await fixture(t);
        const before = state.reads;
        const controller = new AbortController();
        state.measure = () => {
            if (code === "INTEGRITY_ERROR") rows[0] += "hidden change";
            if (code === "CANCELLED") controller.abort();
        };
        state.onRead = () => {
            if (state.reads === before + 10) {
                if (code === "SCOPE_DENIED") host.status = "regressed";
                if (code === "BUDGET_EXCEEDED") state.cap = 1;
            }
        };
        denied(await index.recallLesson(req, controller.signal), code);
    }
});

test("M17 a live regression stops the very next read of the lesson chain", async (t) => {
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
        const { index, req, state, host } = await fixture(t);
        const before = state.reads;
        state.onRead = () => {
            if (state.reads === before + n) host.status = "regressed";
        };
        denied(await index.recallLesson(req));
        assert.equal(state.reads - before, n);
    }
});
test("M17 metadata mismatches fail before reading any original, and token limits also cover evidence", async (t) => {
    const { index, req, host, state } = await fixture(t);
    const before = state.reads;
    const original = host.success;
    host.success = host.proposal;
    denied(await index.recallLesson(req), "INTEGRITY_ERROR");
    host.success = { ...original, sha256: sha("other") };
    denied(await index.recallLesson(req), "INTEGRITY_ERROR");
    assert.equal(state.reads, before);
    host.success = original;
    const value = ok(await index.recallLesson(req));
    denied(await index.recallLesson({ ...req, maxTokens: value.tokens.upper - 1 }), "BUDGET_EXCEEDED");
    denied(await index.recallLesson({ ...req, maxBytes: value.bytes - 1 }), "BUDGET_EXCEEDED");
    state.measure = () => {
        host.commit = "d".repeat(40);
    };
    denied(await index.recallLesson(req), "INTEGRITY_ERROR");
});
