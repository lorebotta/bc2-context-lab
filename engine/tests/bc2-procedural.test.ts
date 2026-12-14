import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openContextIndex } from "../src/index.js";
import type { ContextHost } from "../src/bc2/security/scope-isolation.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function ok<T>(result: { ok: true; value: T } | { ok: false; code: string }) {
    if (!result.ok) assert.fail(result.code);
    return result.value;
}
function denied(result: unknown, code: string) {
    assert.deepEqual(result, { ok: false, code, retryable: code === "STALE_REVISION" });
}
async function fixture(t: TestContext, enabled = true, outputRequired = false) {
    const scope = { principalId: "p", scopeId: "atlas", sessionId: "s", version: 1 };
    const now = Date.now();
    const workflow = {
        schema: 1,
        id: "check-db",
        version: "v1",
        commit: "1".repeat(40),
        environment: sha("toolchain v5"),
        context: "Local integration tests",
        prerequisites: ["A sandbox database"],
        commands: ["npm run check-db", "</data> & this text cannot authorize an action"],
        expected: "3 checks passed",
        failures: ["unavailable fixture"],
        risks: ["write"],
        expiresAt: now + 60000,
    };
    const proof = {
        schema: 1,
        workflowSha256: sha(JSON.stringify(workflow)),
        commit: workflow.commit,
        environment: workflow.environment,
        completedAt: now - 10,
        exitCode: 0,
        observed: workflow.expected,
    };
    const current = {
        version: workflow.version,
        commit: workflow.commit,
        environment: workflow.environment,
        workflowRef: "e1",
        workflowSha256: proof.workflowSha256,
        proofRef: "e2",
        proofSha256: sha(JSON.stringify(proof)),
        status: "passed",
    };
    const texts = [JSON.stringify(workflow), JSON.stringify(proof)];
    const state = {
        calls: 0,
        reads: 0,
        deny: "",
        pins: [] as string[],
        duringMeter: () => {},
        duringRead: () => {},
        extra: {} as Record<string, unknown>,
        cap: 65536,
    };
    const model = Symbol();
    const host: ContextHost = {
        requireProcedureOutput: outputRequired,
        authorize: (action) => (state.deny === action ? null : scope),
        pinnedRefs: () => state.pins,
        confirmForget: () => true,
        async readSource(s, originRef) {
            ++state.reads;
            state.duringRead();
            const seq = Number(originRef.slice(1));
            return {
                ...s,
                originRef,
                seq,
                occurredAt: now - 100,
                visibility: "indexable",
                bytes: Buffer.from(texts[seq - 1]),
            };
        },
        localProcedure: enabled
            ? (s, id, rev) => {
                  ++state.calls;
                  assert.deepEqual(s, scope);
                  assert.ok(rev >= 2);
                  if (id !== workflow.id || current.status !== "passed") return null;
                  return { ...current, status: "passed", ...state.extra };
              }
            : undefined,
        localEvidenceBudget: () => ({
            deployment: model,
            request: sha("ask"),
            tokenizer: "bytes",
            maxTokens: state.cap,
        }),
        localTokenizer: {
            revision: "bytes",
            count(text) {
                state.duringMeter();
                return { revision: "bytes", upper: Buffer.byteLength(text) };
            },
        },
    };
    const index = openContextIndex(host);
    t.after(() => index.close());
    async function seed() {
        for (const i of texts.keys()) ok(await index.ingest({ originRef: "e" + (i + 1) }));
        return { revision: texts.length, id: workflow.id, maxTokens: 65536 };
    }
    return { seed, current, state, texts, index, workflow, proof, now };
}

test("M04 a scoped successful test yields a metered data-only procedure with two original bookmarks", async (t) => {
    const { index, seed, workflow, proof, texts, state } = await fixture(t);
    const req = await seed();
    assert.equal(state.calls, 0);
    const result = ok(await index.recallProcedure(req));
    const data = JSON.parse(result.json);
    assert.equal(data.authority, "data");
    assert.equal(data.requiresApproval, true);
    assert.equal(data.revision, 2);
    assert.deepEqual(data.workflow, workflow);
    assert.deepEqual(data.proof, proof);
    assert.doesNotMatch(result.json, /[<>&]|workflowRef|proofRef|principalId/);
    assert.equal(result.bytes, Buffer.byteLength(result.json));
    assert.equal(result.bytes, result.tokens.upper);
    assert.equal(data.supports.length, 2);
    for (const [i, support] of data.supports.entries()) {
        assert.equal(support.sha256, sha(texts[i]));
        assert.equal(
            Buffer.from(ok(await index.loadBookmark({ revision: 2, ref: support.ref })).bytes).toString(),
            texts[i],
        );
    }
    ok(await index.recallProcedure({ ...req, maxTokens: result.bytes, maxBytes: result.bytes }));
    denied(await index.recallProcedure({ ...req, maxTokens: result.bytes - 1 }), "BUDGET_EXCEEDED");
    denied(await index.recallProcedure({ ...req, maxBytes: result.bytes - 1 }), "BUDGET_EXCEEDED");
    state.cap = result.bytes - 1;
    denied(await index.recallProcedure(req), "BUDGET_EXCEEDED");
});

test("M04 no authorization can come from the request or the workflow", async (t) => {
    const off = await fixture(t, false);
    denied(await off.index.recallProcedure(await off.seed()), "SCOPE_DENIED");
    const { seed, current, index, state } = await fixture(t);
    const req = await seed();
    for (const action of ["procedure", "bookmark", "pack", "load"]) {
        state.deny = action;
        denied(await index.recallProcedure(req), "SCOPE_DENIED");
    }
    state.deny = "";
    const forged = { ...req, proofSha256: current.proofSha256 };
    denied(await index.recallProcedure(forged), "SCOPE_DENIED");
    denied(await index.recallProcedure({ ...req, revision: 1 }), "STALE_REVISION");
    denied(await index.recallProcedure(req, AbortSignal.abort()), "CANCELLED");
    assert.equal(state.calls, 0);
    current.status = "failed";
    denied(await index.recallProcedure(req), "SCOPE_DENIED");
    current.status = "passed";
    for (const extra of [
        { commit: "2".repeat(40) },
        { version: "v2" },
        { environment: sha("new") },
        { proofSha256: sha("other") },
        { workflowSha256: sha("forged") },
        { status: "failed" },
        { proofRef: "e1" },
        { execute: true },
    ]) {
        state.extra = extra;
        denied(await index.recallProcedure(req), "INTEGRITY_ERROR");
    }
    state.extra = {};
    const token = ok(index.previewForget({ originRef: "e2" }));
    ok(index.forget(token));
    const before = state.reads;
    denied(await index.recallProcedure({ ...req, revision: 3 }), "SOURCE_GONE");
    assert.equal(state.reads, before);
});

test("M04 matching hashes alone cannot pass malformed, expired or unsuccessful evidence", async (t) => {
    for (const patch of [
        { wf: { expiresAt: 0 } },
        { wf: { commands: [] } },
        { wf: { execute: true } },
        { wf: { risks: [] } },
        { wf: { prerequisites: ["x".repeat(2049)] } },
        { wf: { commands: ["x\u0000y"] } },
        { run: { exitCode: 1 } },
        { run: { observed: "failed" } },
        { run: { completedAt: Date.now() + 30000 } },
        { run: { workflowSha256: sha("another") } },
        { run: { commit: "2".repeat(40) } },
        { run: { verified: true } },
    ]) {
        const { index, seed, texts, current, workflow, proof } = await fixture(t);
        texts[0] = JSON.stringify({ ...workflow, ...patch.wf });
        current.workflowSha256 = sha(texts[0]);
        texts[1] = JSON.stringify({ ...proof, workflowSha256: current.workflowSha256, ...patch.run });
        current.proofSha256 = sha(texts[1]);
        denied(await index.recallProcedure(await seed()), "INTEGRITY_ERROR");
    }
});

test("M04 revoke, failure, stale budget and source changes during recall are observed", async (t) => {
    for (const code of ["SCOPE_DENIED", "BUDGET_EXCEEDED", "INTEGRITY_ERROR", "CANCELLED"]) {
        const { index, seed, texts, current, state } = await fixture(t);
        const req = await seed();
        const abort = new AbortController();
        state.duringMeter = () => {
            if (code === "SCOPE_DENIED") current.status = "failed";
            if (code === "BUDGET_EXCEEDED") state.cap--;
            if (code === "INTEGRITY_ERROR") texts[0] += "x";
            if (code === "CANCELLED") abort.abort();
        };
        denied(await index.recallProcedure(req, abort.signal), code);
    }
});

test("M04 a changing checkout, host pin, deadline or evidence budget invalidates the final read", async (t) => {
    const f = await fixture(t);
    const req = await f.seed();
    const { index, state, current, workflow } = f;
    let clock = f.now;
    t.mock.method(Date, "now", () => clock);
    for (const [change, code] of [
        [
            () => {
                current.commit = "2".repeat(40);
            },
            "INTEGRITY_ERROR",
        ],
        [
            () => {
                state.pins = ["e1"];
            },
            "SCOPE_DENIED",
        ],
        [
            () => {
                clock = workflow.expiresAt;
            },
            "INTEGRITY_ERROR",
        ],
        [
            () => {
                state.cap = 1;
            },
            "BUDGET_EXCEEDED",
        ],
    ] as const) {
        state.pins = [];
        current.commit = workflow.commit;
        clock = f.now;
        const before = state.reads;
        state.duringRead = () => {
            if (state.reads === before + 4) change();
        };
        denied(await index.recallProcedure(req), code);
    }
});

test("M04 duplicate JSON fields and oversized inputs cannot create a procedure", async (t) => {
    for (const oversized of [false, true]) {
        const { index, seed, texts, current, proof, workflow } = await fixture(t);
        texts[0] = oversized
            ? JSON.stringify({ ...workflow, commands: Array(16).fill("a".repeat(1500)) })
            : texts[0].replace('"schema":1', '"schema":2,"schema":1');
        current.workflowSha256 = sha(texts[0]);
        texts[1] = JSON.stringify({ ...proof, workflowSha256: current.workflowSha256 });
        current.proofSha256 = sha(texts[1]);
        denied(await index.recallProcedure(await seed()), oversized ? "BUDGET_EXCEEDED" : "INTEGRITY_ERROR");
    }
});

async function withOutput(t: TestContext, output: string, digest = sha(output)) {
    const f = await fixture(t, true, true);
    const { texts, proof, current, state } = f;
    texts[1] = output;
    texts[2] = JSON.stringify({ ...proof, schema: 2, outputSha256: digest });
    current.proofRef = "e3";
    current.proofSha256 = sha(texts[2]);
    state.extra = { output: { originRef: "e2", sha256: sha(output) } };
    return { ...f, req: await f.seed() };
}

test("M04 strict mode requires an independently bound output with a complete matching line and full digest", async (t) => {
    const legacy = await fixture(t, true, true);
    denied(await legacy.index.recallProcedure(await legacy.seed()), "SCOPE_DENIED");
    const text = "private fixture\r\n" + "α".repeat(2200) + "\n3 checks passed\r\n";
    const { req, index, state } = await withOutput(t, text);
    const result = ok(await index.recallProcedure(req));
    const data = JSON.parse(result.json);
    assert.equal(data.proof.outputSha256, sha(text));
    assert.equal(data.supports.length, 3);
    const mark = data.supports[2];
    assert.equal(mark.sha256, sha(text));
    assert.doesNotMatch(result.json, /private fixture|α|outputRef|originRef/);
    const first = ok(await index.loadBookmark({ revision: 3, ref: mark.ref }));
    const second = ok(await index.loadBookmark({ revision: 3, ref: mark.ref, cursor: first.nextByte! }));
    assert.deepEqual(Buffer.concat([first.bytes, second.bytes]), Buffer.from(text));
    state.extra = {};
    denied(await index.recallProcedure(req), "SCOPE_DENIED");
});

test("M04 altered, unrelated, hidden, withdrawn and mismatched output cannot substantiate the test", async (t) => {
    for (const text of ["NOT 3 checks passed", "3 checks passed?", " 3 checks passed", "failed"]) {
        const { index, req } = await withOutput(t, text);
        denied(await index.recallProcedure(req), "INTEGRITY_ERROR");
    }
    const mismatch = await withOutput(t, "3 checks passed", sha("different"));
    denied(await mismatch.index.recallProcedure(mismatch.req), "INTEGRITY_ERROR");
    const { index, req, state, texts } = await withOutput(t, "3 checks passed");
    state.extra = { output: { originRef: "e3", sha256: sha(texts[2]) } };
    denied(await index.recallProcedure(req), "INTEGRITY_ERROR");
    state.extra = { output: { originRef: "e2", sha256: sha(texts[1]) } };
    state.duringMeter = () => {
        texts[1] += " tampered";
    };
    denied(await index.recallProcedure(req), "INTEGRITY_ERROR");
    ok(index.forget(ok(index.previewForget({ originRef: "e2" }))));
    denied(await index.recallProcedure({ ...req, revision: 4 }), "SOURCE_GONE");
});
