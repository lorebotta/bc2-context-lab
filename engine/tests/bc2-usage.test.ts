import { test } from "node:test";
import assert from "node:assert/strict";
import {
    noteCalibrationPair,
    settleOverflowCalibration,
    settleUsageReport,
    withCacheCapture,
} from "../src/cache-ledger.js";
import { createSession } from "../src/session.js";
import { deploymentMeter, type Deployment } from "../src/bc2/cognitive/deployment-meter.js";
import {
    bindUsageSession,
    captureWireUsage,
    deploymentCapacity,
    evidenceBudget,
    enforceWireBudget,
    withWireBudget,
} from "../src/bc2/wire-budget.js";

const endpoint = "https://local.invalid/v1/chat/completions";
const profile: Deployment = {
    endpoint,
    remoteConsent: { version: "fixture", currentVersion: () => "fixture" },
    wire: "openai",
    model: "m",
    revision: "r1",
    window: 10000,
    maxInput: 9500,
    maxOutput: 1000,
    margin: 500,
    count: () => ({ upper: 5000, textEstimate: 4500, textOnly: true }),
};
const body = (text: string, model = "m") => JSON.stringify({ model, messages: [{ role: "user", content: text }] });
function fixture() {
    const session = createSession("usage-a");
    const other = createSession("usage-b");
    const meter = deploymentMeter([profile, { ...profile, model: "n" }, { ...profile, endpoint: endpoint + "/alt" }]);
    function run<T>(fn: () => T, policy?: { disabled?: boolean; max?: number }) {
        return withWireBudget(meter, () => {
            bindUsageSession(session, policy);
            return fn();
        });
    }
    function check(text: string, policy?: { disabled?: boolean; max?: number }) {
        return run(() => deploymentCapacity(() => endpoint, body(text)), policy);
    }
    async function settle(
        text: string,
        total: number,
        options: {
            image?: number;
            foreign?: boolean;
            overflow?: boolean;
            altered?: boolean;
            disabled?: boolean;
            duplicate?: boolean;
            delay?: Promise<void>;
        } = {},
    ) {
        await run(
            () =>
                withCacheCapture(session, async () => {
                    const payload = body(text);
                    noteCalibrationPair(session, {
                        estimate: 4500,
                        imageTokens: options.image ?? 0,
                        origin: endpoint,
                        model: "m",
                        onBilled: captureWireUsage(session, endpoint, payload),
                    });
                    const receive = enforceWireBudget(endpoint, {
                        method: "POST",
                        body: options.altered ? body("altered") : payload,
                    });
                    assert.ok(receive);
                    receive(new Response(null, { status: options.overflow ? 413 : 200 }));
                    await options.delay;
                    if (options.overflow) settleOverflowCalibration(session, total, endpoint);
                    else
                        settleUsageReport(session, {
                            total,
                            reportedCached: total / 2,
                            upstream: options.foreign ? "https://other.invalid" : endpoint,
                        });
                    if (options.duplicate)
                        settleUsageReport(session, { total: 16000, reportedCached: null, upstream: endpoint });
                }),
            { disabled: options.disabled },
        );
    }
    return { meter, session, other, check, settle, run };
}

test("actual usage raises the identical payload floor and only forecasts new bodies", async () => {
    const f = fixture();
    await f.settle("first", 8100, { duplicate: true });
    assert.equal(f.check("first")?.input, 8100);
    assert.equal(f.run(() => evidenceBudget(f.meter, endpoint, body("first"), 20))?.maxTokens, 380);
    assert.equal(f.check("next")?.forecast, 5000);
    await f.settle("second", 9900, { overflow: true });
    assert.equal(f.check("second")?.fits, false);
    assert.throws(() => f.run(() => enforceWireBudget(endpoint, { body: body("second") })), /BUDGET_EXCEEDED/);
    const next = f.check("next");
    assert.equal(next?.forecast, 9000);
    assert.equal(f.run(() => evidenceBudget(f.meter, endpoint, body("next"), 0)), null);
    assert.equal(f.run(() => evidenceBudget(f.meter, endpoint, body("next"), 0), { disabled: true })?.maxTokens, 3500);
    assert.equal(next?.input, 5000);
    assert.equal(next?.fits, true);
    assert.ok(f.run(() => enforceWireBudget(endpoint, { body: body("next") })));
    assert.equal(f.check("next", { max: 1.5 })?.forecast, 6750);
    assert.equal(f.check("next", { disabled: true })?.forecast, 5000);
    for (const [url, payload, session] of [
        [endpoint, body("first"), f.other],
        [endpoint, body("first", "n"), f.session],
        [endpoint + "/alt", body("first"), f.session],
    ] as const) {
        assert.equal(f.meter(url, payload, { session })?.input, 5000);
        assert.equal(f.meter(url, payload, { session })?.forecast, 5000);
    }
    assert.equal(
        deploymentMeter([{ ...profile, revision: "r2" }])(endpoint, body("first"), { session: f.session })?.input,
        5000,
    );
});
test("no learning from image, wrong origin, changed send, policy opt-out or implausible usage", async () => {
    for (const options of [{ image: 4 }, { foreign: true }, { altered: true }, { disabled: true }, {}]) {
        const f = fixture();
        const total = Object.keys(options).length ? 8100 : 50000;
        await f.settle("a", total, options);
        await f.settle("b", total, options);
        assert.equal(f.check("a")?.input, 5000);
        assert.equal(f.check("c")?.forecast, 5000);
    }
});
test("out of order captures bind independent receipts, and the window stays bounded", async () => {
    const f = fixture();
    let release!: () => void;
    const delay = new Promise<void>((resolve) => {
        release = resolve;
    });
    const pending = f.settle("slow", 8000, { delay });
    await f.settle("fast", 7000);
    release();
    await pending;
    assert.equal(f.check("slow")?.input, 8000);
    assert.equal(f.check("fast")?.input, 7000);
    await f.settle("new", 3000);
    assert.equal(f.check("new")?.input, 5000);
    assert.equal(f.check("another")?.forecast, 5000);
    await f.settle("last", 4000);
    assert.equal(f.check("fast")?.input, 5000);
});
test("an unqualified text estimate never enables learning", () => {
    for (const count of [
        () => ({ upper: 5000, textEstimate: 4500 }),
        () => ({ upper: 5000, textEstimate: 1999, textOnly: true as const }),
        () => ({ upper: 5000 }),
    ]) {
        const session = {};
        const read = deploymentMeter([{ ...profile, count }]);
        const measured = read(endpoint, body("no attestation"), { session });
        assert.ok(measured);
        assert.equal(measured.observe, undefined);
    }
});
