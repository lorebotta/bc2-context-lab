import test from "node:test";
import assert from "node:assert/strict";
import { createContextOrchestrator } from "../src/index.js";
import { createSession } from "../src/session.js";
import {
    noteCalibrationPair,
    settleUsageReport,
    settleOverflowCalibration,
    streamUsageObserver,
    withCacheCapture,
} from "../src/cache-ledger.js";
import { bindUsageSession, captureWireContinuation, captureWireUsage, enforceWireBudget } from "../src/bc2/wire-budget.js";
import type { Deployment } from "../src/bc2/cognitive/deployment-meter.js";

const endpoint = "http://127.0.0.1:29999/v1/test";
const profile: Deployment = {
    endpoint,
    model: "m",
    revision: "r1",
    wire: "openai",
    window: 10000,
    maxInput: 9000,
    maxOutput: 500,
    margin: 20,
    count: () => ({ upper: 5000 }),
};
const secret = "PRIVATE_TEST_CANARY";
function fixture(wire: Deployment["wire"] = "openai", pricesUsdPerMillion?: Deployment["pricesUsdPerMillion"]) {
    const session = createSession("bc2-a");
    const grant = {};
    const current: { scope: object | null; fail: boolean } = { scope: grant, fail: false };
    const app = createContextOrchestrator(
        [
            { ...profile, wire, pricesUsdPerMillion },
            { ...profile, model: "n", wire },
        ],
        {
            providerCacheMetrics: {
                currentScope: () => {
                    if (current.fail) throw new Error(secret);
                    return current.scope;
                },
            },
        },
    );
    const lane = wire === "google" ? "contents" : wire === "responses" ? "input" : "messages";
    const request = (parts: unknown[], over: Record<string, unknown> = {}) =>
        JSON.stringify({ model: "m", tools: [{ name: "test" }], [lane]: parts, ...over });
    type Report = {
        total: number;
        reportedCached: number | null;
        creation?: number;
        output?: number;
        protocol?: string;
        model?: string;
        upstream?: string;
    };
    const report = { total: 100, reportedCached: 60, creation: 10 };
    function send(
        body: string,
        opts: {
            session?: typeof session;
            otherBody?: string;
            status?: number;
            image?: boolean;
            wait?: Promise<void>;
            usage?: Report;
            duplicate?: boolean;
            overflow?: boolean;
            disable?: boolean;
        } = {},
    ) {
        const owner = opts.session ?? session;
        return app.run(() =>
            withCacheCapture(owner, async () => {
                bindUsageSession(owner, { disabled: opts.disable });
                const pair = captureWireUsage(owner, endpoint, body);
                noteCalibrationPair(owner, {
                    estimate: 3000,
                    imageTokens: opts.image ? 10 : 0,
                    origin: endpoint,
                    model: "m",
                    onBilled: pair,
                    onUsage: pair?.report,
                });
                const actual = opts.otherBody ?? body;
                const options = { method: "POST", body: actual };
                const receive = enforceWireBudget(endpoint, options)!;
                assert.equal(options.body, actual);
                receive(new Response(null, { status: opts.status ?? 200 }));
                await opts.wait;
                if (opts.overflow) {
                    settleOverflowCalibration(owner, 7500, endpoint);
                    return;
                }
                const usage = {
                    upstream: endpoint,
                    model: JSON.parse(actual).model,
                    protocol: wire,
                    ...(opts.usage ?? report),
                };
                settleUsageReport(owner, usage);
                if (opts.duplicate) settleUsageReport(owner, usage);
            }),
        );
    }
    return { app, grant, current, session, request, send };
}
for (const wire of ["openai", "anthropic", "responses", "google"] as const)
    test("M13 " + wire + " exact serialized append does not imply a provider hit", async () => {
        const { app, send, request } = fixture(wire);
        const head = { role: "user", content: secret + ' 🦀},[ ]\\"' };
        const tail = { role: "assistant", content: "abc" };
        await send(request([head]), { duplicate: true });
        await send(request([head, tail]), { usage: { total: 150, reportedCached: 0 } });
        await send(request([head, tail]), { usage: { total: 200, reportedCached: null } });
        await send(request([{ content: head.content, role: "user" }, tail]));
        await send(request([head, tail], { tools: [{ name: "new" }] }));
        await send(request([head, tail], { tools: [{ name: "new" }], system: "new system" }));
        await send(request([head, tail], { tools: [{ name: "new" }], system: "new system", temperature: 0 }));
        const s = app.providerCacheStats!;
        assert.deepEqual(
            [
                s.attempts,
                s.first,
                s.append,
                s.identical,
                s.historyChanged,
                s.toolsChanged,
                s.systemChanged,
                s.envelopeChanged,
            ],
            [7, 1, 1, 1, 1, 1, 1, 1],
        );
        assert.equal(s.receipts, 7);
        assert.equal(s.readReports, 6);
        assert.equal(s.readHits, 5);
        assert.equal(s.readTokens, 300);
        assert.equal(s.writeTokens, 50);
        assert.equal(s.writeReports, 5);
        assert.equal(s.inputTokens, 850);
        assert.equal(s.inputWithReadReport, 650);
        assert.equal(s.stableReadReports, 1);
        assert.equal(s.stableReadHits, 0);
        assert.ok(Object.isFrozen(s));
        assert.doesNotMatch(JSON.stringify(s), /PRIVATE|bc2-a|127\.0|[a-f0-9]{64}/);
    });
test("M13 isolates scopes, deployments and session identities and discards late settlements on revocation", async () => {
    const { app, current, grant, send, request } = fixture();
    const body = request(["one"]);
    await send(body);
    await send(body, { session: createSession("bc2-a") });
    await send(request(["one"], { model: "n" }));
    assert.equal(app.providerCacheStats!.first, 3);
    let release!: () => void;
    const wait = new Promise<void>((r) => {
        release = r;
    });
    const pending = send(body, { wait });
    current.scope = {};
    release();
    await pending;
    assert.equal(app.providerCacheStats, undefined);
    current.scope = grant;
    assert.equal(app.providerCacheStats, undefined);
    assert.equal(createContextOrchestrator([profile]).providerCacheStats, undefined);
});
test("M13 ignores invalid, mismatched and failed samples without mistaking absence for zero or training image calibration", async () => {
    const { app, request, send } = fixture();
    const body = request(["abc"]);
    await send(body, { otherBody: request(["altered"]) });
    await send(body, { disable: true });
    await send(body, { status: 413, overflow: true });
    await send(body, { status: 502 });
    await send(body, { usage: { total: 20, reportedCached: 21 } });
    await send(body, { usage: { total: 20, reportedCached: 10, creation: 11 } });
    await send(body, { usage: { total: 20, reportedCached: 0.1 } });
    await send(body, { usage: { total: 20, reportedCached: 1, upstream: "http://other.invalid" } });
    await send(body, { usage: { total: 20, reportedCached: 1, model: "n" } });
    await send(body, { usage: { total: 20, reportedCached: 1, protocol: "google" } });
    await send(body, { image: true, usage: { total: 90, reportedCached: null, creation: 4 } });
    const s = app.providerCacheStats!;
    assert.deepEqual(
        [s.attempts, s.receipts, s.readReports, s.inputTokens, s.writeReports, s.writeTokens],
        [9, 1, 0, 90, 1, 4],
    );
});
test("M13 classifications follow dispatch order while provider reports may arrive in reverse order", async () => {
    const { app, send, request } = fixture();
    let release!: () => void;
    const wait = new Promise<void>((r) => {
        release = r;
    });
    const first = send(request(["a"]), { wait });
    await send(request(["a", "b"]), { usage: { total: 800, reportedCached: 0 } });
    release();
    await first;
    await send(request(["a", "b", "c"]));
    const s = app.providerCacheStats!;
    assert.deepEqual([s.first, s.append, s.stableReadReports, s.stableReadHits, s.readHits], [1, 2, 2, 1, 2]);
});
test("M13 unsupported arrays break the baseline and a failing grant callback never grants access", async () => {
    const { app, current, send, request } = fixture();
    await send(request(["abc"]));
    await send(request([]));
    await send(request(["abc"]));
    const s = app.providerCacheStats!;
    assert.deepEqual([s.attempts, s.first, s.unsupported, s.receipts], [3, 2, 1, 3]);
    current.fail = true;
    await send(request(["abc"]));
    assert.equal(app.providerCacheStats, undefined);
});

test("M13 classifies system and developer changes independently of message array growth", async () => {
    const { app, request, send } = fixture();
    const user = { role: "user", content: "one" };
    const developer = { role: "developer", content: "two" };
    await send(request([{ role: "system", content: "s" }, user]));
    await send(request([{ role: "system", content: "t" }, user]));
    await send(request([{ role: "system", content: "t" }, user, developer]));
    assert.equal(app.providerCacheStats!.systemChanged, 2);
    assert.equal(app.providerCacheStats!.append, 0);
});
test("M13 grant validation suppresses private exception details and refused requests leave no usage trace", async () => {
    const bad = Object.defineProperty({}, "currentScope", {
        get() {
            throw new Error(secret);
        },
    }) as { currentScope: () => object };
    assert.throws(() => createContextOrchestrator([profile], { providerCacheMetrics: bad }), /^Error: SCOPE_DENIED$/);
    const { app, request, send } = fixture();
    await assert.rejects(send(request(["x"], { max_tokens: 501 })), /BUDGET_EXCEEDED/);
    assert.equal(app.providerCacheStats!.attempts, 0);
});
test("M13 numeric prefixes, unobserved lengths and long unsigned and signed histories stay byte exact", async () => {
    const { app, request, send } = fixture();
    await send(request([1]));
    await send(request([12, 3]));
    const signed = {
        role: "assistant",
        content: [{ type: "thinking", thinking: "a".repeat(524288), signature: "abcXYZ" }],
    };
    await send(request([signed]));
    await send(request([signed, "ok"]));
    await send(request([{ ...signed, content: [{ ...signed.content[0], signature: "abcXYa" }] }, "ok"]));
    await send(request(Array(8193).fill("a")));
    await send(request(["x".repeat(8 * 1024 ** 2)]));
    const s = app.providerCacheStats!;
    assert.deepEqual([s.historyChanged, s.append, s.unsupported, s.receipts], [3, 1, 2, 7]);
});

const rates = { version: "local-r1", input: 2.5, cacheRead: 0.25, cacheWrite: 3.125, output: 10 };
test("M13 quotes only complete matched usage once at immutable deployment rates and honors revocation", async () => {
    const prices = { ...rates };
    const { app, request, send, current } = fixture("anthropic", prices);
    const body = request(["one"]);
    assert.equal(app.providerCostUsd, null);
    prices.input = 0;
    prices.version = "replaced";
    await send(body, { usage: { total: 100, reportedCached: 60, creation: 10, output: 4 }, duplicate: true });
    assert.deepEqual(app.providerCostUsd, {
        version: "local-r1",
        receipts: 1,
        inputTokens: 100,
        outputTokens: 4,
        input: "0.000075",
        cacheRead: "0.000015",
        cacheWrite: "0.00003125",
        output: "0.00004",
        total: "0.00016125",
    });
    const quote = app.providerCostUsd;
    assert.ok(Object.isFrozen(quote));
    for (const usage of [
        { total: 100, reportedCached: null, creation: 0, output: 4 },
        { total: 100, reportedCached: 60, output: 4 },
        { total: 100, reportedCached: 60, creation: 0 },
        { total: 100, reportedCached: 60, creation: 0, output: 0.5 },
        { total: 100, reportedCached: 60, creation: 0, output: -1 },
    ])
        await send(body, { usage });
    await send(request(["two"], { model: "n" }), { usage: { total: 100, reportedCached: 60, creation: 0, output: 4 } });
    assert.equal(app.providerCacheStats!.receipts, 7);
    assert.deepEqual(app.providerCostUsd, quote);
    current.scope = null;
    assert.equal(app.providerCostUsd, undefined);
});
test("M13 exact pricing works with explicit zeroes and fractional cents, never estimates unreported reads", async () => {
    const { app, request, send } = fixture("openai", { ...rates, input: 0.000001, cacheRead: 0, output: 0 });
    await send(request([1]), { usage: { total: 1, reportedCached: null, output: 4 } });
    assert.equal(app.providerCostUsd, null);
    await send(request([2]), { usage: { total: 1, reportedCached: 0, output: 0 } });
    await send(request([3]), { usage: { total: 2, reportedCached: 1, output: 2 } });
    assert.deepEqual(app.providerCostUsd, {
        version: "local-r1",
        receipts: 2,
        inputTokens: 3,
        outputTokens: 2,
        input: "0.000000000002",
        cacheRead: "0",
        cacheWrite: "0",
        output: "0",
        total: "0.000000000002",
    });
    assert.equal(createContextOrchestrator([profile]).providerCostUsd, undefined);
});
test("M13 rejects ambiguous or invalid price snapshots without echoing their contents", () => {
    const grant = {};
    for (const value of [NaN, Infinity, -1, 0.0000001, 1e12, undefined, "2"]) {
        const prices = { ...rates, input: value } as typeof rates;
        assert.throws(() => fixture("openai", prices), /^Error: PROVIDER_LIMIT$/);
    }
    assert.throws(() => fixture("google", { ...rates, version: "" }), /^Error: PROVIDER_LIMIT$/);
    assert.throws(
        () =>
            createContextOrchestrator(
                [
                    { ...profile, pricesUsdPerMillion: rates },
                    { ...profile, model: "n", pricesUsdPerMillion: { ...rates, version: "mixed" } },
                ],
                { providerCacheMetrics: { currentScope: () => grant } },
            ),
        /^Error: PROVIDER_LIMIT$/,
    );
});

test("M13 time belongs to the first matching decoded text only, from dispatch through settlement", async (t) => {
    let now = 100;
    t.mock.method(performance, "now", () => now);
    const { app, request, session } = fixture();
    const body = request(["one"]);
    await app.run(() => withCacheCapture(session, async () => {
        bindUsageSession(session);
        const pair = captureWireUsage(session, endpoint, body)!;
        const receive = enforceWireBudget(endpoint, { method: "POST", body })!;
        assert.equal(streamUsageObserver(session, "openai", endpoint), undefined);
        now = 101;
        receive(new Response(null));
        assert.equal(streamUsageObserver(createSession("bc2-a"), "openai", endpoint), undefined);
        assert.equal(streamUsageObserver(session, "google", endpoint), undefined);
        assert.equal(streamUsageObserver(session, "openai", "https://other.invalid"), undefined);
        const owner = streamUsageObserver(session, "openai", endpoint)!;
        const tick = owner.firstText;
        assert.equal(streamUsageObserver(session, "openai", endpoint), undefined);
        now = 102.125;
        tick();
        now = 500;
        tick();
        assert.equal(app.providerCacheStats!.firstTextSamples, 0);
        pair.report!({ total: 120, reportedCached: null, protocol: "openai" });
        assert.equal(app.providerCacheStats!.receipts, 0);
        owner.settle({ inputTokens: 120 });
        owner.settle({ inputTokens: 240 });
        tick();
        const stats = app.providerCacheStats!;
        assert.equal(stats.inputTokens, 120);
        assert.deepEqual([stats.firstTextSamples, stats.firstTextMicros, stats.firstTextMaxMicros], [1, 2125, 2125]);
    }));
});

test("M13 stream receipts remain scoped after replacement, refused refetch, revocation or capture close", async () => {
    for (const mode of ["same", "other", "failed", "foreign", "rebound", "revoked", "closed", "wrong-bytes"]) {
        const { app, request, session, current } = fixture();
        const body = request(["one"]);
        const next = mode === "same" ? body : request(["two"]);
        await app.run(async () => {
            let late: ReturnType<typeof streamUsageObserver>;
            await withCacheCapture(session, async () => {
                bindUsageSession(session);
                captureWireUsage(session, endpoint, body);
                enforceWireBudget(endpoint, { body })!(new Response(null));
                const first = streamUsageObserver(session, "openai", endpoint)!;
                captureWireContinuation(session, endpoint, next);
                const receive = enforceWireBudget(endpoint, { body: mode === "wrong-bytes" ? body : next })!;
                receive(new Response(null, { status: mode === "failed" ? 502 : 200 }));
                const second = streamUsageObserver(session, "openai", endpoint);
                assert.equal(!!second, mode !== "failed" && mode !== "wrong-bytes", mode);
                second?.firstText();
                if (mode === "foreign") session.transient = { requestMembership: { member: false, needle: "foreign" } };
                if (mode === "rebound") bindUsageSession(session);
                if (mode === "revoked") current.scope = null;
                if (mode === "closed") late = second;
                else second?.settle({ inputTokens: 9 });
                first.settle({ inputTokens: 2 });
                first.settle({ inputTokens: 4 });
            });
            late?.settle({ inputTokens: 90 });
        });
        const stats = app.providerCacheStats;
        if (mode === "revoked") {
            assert.equal(stats, undefined);
            continue;
        }
        const denied = mode === "foreign" || mode === "rebound";
        const complete = mode === "same" || mode === "other";
        assert.deepEqual([stats!.attempts, stats!.receipts, stats!.inputTokens, stats!.firstTextSamples],
            [mode === "wrong-bytes" ? 1 : 2, denied ? 0 : complete ? 2 : 1, denied ? 0 : complete ? 11 : 2, Number(complete)], mode);
    }
});
