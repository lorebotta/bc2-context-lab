import { strict as assert } from "node:assert";
import test from "node:test";
import { inspectBudget } from "../src/bc2/cognitive/context-budget.js";
import { recover, type Recovery } from "../src/bc2/compression/emergency-recovery.js";

const limits = { window: 262144, output: 1024, margin: 0 };
const fixture = { pending: 1035318, incoming: 362186, usage: 230401 };
const wires = ["anthropic", "openai", "responses", "google"] as const;
function render(wire: (typeof wires)[number], text: string) {
    const turn = { role: "user", content: text };
    switch (wire) {
        case "google":
            return JSON.stringify({ contents: [{ role: "user", parts: [{ text }] }] });
        case "responses":
            return JSON.stringify({ input: [turn], max_output_tokens: 1024 });
        default:
            return JSON.stringify({ messages: [turn], max_tokens: 1024 });
    }
}
for (const wire of wires)
    test("#8536 " + wire + " measures the shipped body even under backlog", async () => {
        const original = "中".repeat(fixture.incoming);
        const archive = new Map([["m00001", Buffer.from(original)]]);
        const body = render(wire, original);
        const reduced = render(wire, "m00001");
        const calls: string[] = [];
        const tokens = (s: string) => (s === body ? fixture.incoming : s === reduced ? 100 : Infinity);
        const provider = (s: string) => {
            calls.push(s);
            return tokens(s) > limits.window ? 400 : 200;
        };
        assert.equal(provider(body), 400);
        calls.length = 0;
        assert.ok(fixture.pending > 50000 && fixture.usage < limits.window);
        const result = await recover({
            body,
            limits,
            count: tokens,
            signal: new AbortController().signal,
            stage: async (current) => {
                assert.equal(current, body);
                return { body: reduced, commit: async () => archive.has("m00001") };
            },
        });
        if (result.ok) assert.equal(provider(result.body), 200);
        assert.deepEqual(calls, [reduced]);
        assert.deepEqual(archive.get("m00001"), Buffer.from(original));
    });
test("thresholds use net capacity with hysteresis and hard input/output caps", () => {
    const cap = { window: 120, output: 15, margin: 5 };
    assert.deepEqual(
        [59, 60, 79, 80, 89, 90].map((n) => inspectBudget(n, cap)?.state),
        ["NORMAL", "PREPARE", "PREPARE", "COMPACT", "COMPACT", "EMERGENCY"],
    );
    assert.equal(inspectBudget(85, cap, "EMERGENCY")?.state, "EMERGENCY");
    assert.equal(inspectBudget(84, cap, "EMERGENCY")?.state, "COMPACT");
    assert.equal(inspectBudget(100, cap)?.fits, true);
    assert.equal(inspectBudget(100, { ...cap, maxInput: 99 })?.fits, false);
    assert.equal(inspectBudget(1, { ...cap, maxOutput: 14 }), null);
    for (const n of [NaN, Infinity, -1, 0, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
        assert.equal(inspectBudget(n, cap), null);
        assert.equal(inspectBudget(1, { ...cap, window: n }), null);
    }
});
const base: Recovery = {
    body: "x".repeat(10),
    limits: { window: 6, output: 1, margin: 0 },
    signal: new AbortController().signal,
    count: (body) => body.length,
    stage: async (body) => ({ body: body.slice(1), commit: async () => true }),
};
test("stop before CAS on no progress, counter failure or cancellation", async () => {
    let writes = 0;
    for (const body of [base.body, base.body + "more"]) {
        const res = await recover({ ...base, stage: async () => ({ body, commit: async () => !!++writes }) });
        assert.deepEqual(res, { ok: false, code: "BUDGET_EXCEEDED", rounds: 0 });
    }
    assert.equal(writes, 0);
    for (const override of [
        { count: () => NaN },
        { stage: async () => null },
        { rounds: 17 },
        { stage: async () => ({ body: "x", commit: async () => false }) },
        { signal: AbortSignal.abort() },
    ])
        assert.equal((await recover({ ...base, ...override })).ok, false);
    assert.deepEqual(await recover(base), { ok: false, code: "BUDGET_EXCEEDED", rounds: 4 });
    assert.equal((await recover({ ...base, rounds: 5 })).ok, true);
});
test("hung work is bounded and sees abort", async () => {
    let signal: AbortSignal | undefined;
    const result = await recover({
        ...base,
        timeoutMs: 25,
        stage: async (_, s) => {
            signal = s;
            return new Promise<never>(() => {});
        },
    });
    assert.equal(signal?.aborted, true);
    assert.deepEqual(result, { ok: false, code: "CANCELLED", rounds: 0 });
});
