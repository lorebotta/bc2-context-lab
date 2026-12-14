import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createContextOrchestrator } from "../src/index.js";
import type { Deployment } from "../src/bc2/cognitive/deployment-meter.js";

const local = "http://127.0.0.1:9/v1/responses";
const remote = "https://provider.invalid/v1/responses";
const candidate = (id: string, input = "hello") => ({
    id,
    body: JSON.stringify({ model: id, input, max_output_tokens: 10 }),
});
const request = { task: "summary" as const, candidates: [candidate("large"), candidate("small")], maxMicroUsd: 1000 };
function fixture() {
    const scope = Symbol();
    const state = { scope: null as symbol | null, consent: "yes", calls: [] as string[], onCount: () => {} };
    state.scope = scope;
    const profiles: Deployment[] = ["small", "large", "cloud", "unknown"].map((model, i) => ({
        endpoint: i === 2 ? remote : local,
        model,
        revision: "bytes",
        wire: "responses",
        window: 140,
        maxInput: 125,
        maxOutput: 30,
        margin: 15,
        pricesUsdPerMillion:
            i === 3 ? undefined : { version: "v1", input: i + 1, cacheRead: 0, cacheWrite: 2 * (i + 1), output: 3 },
        count: (s) => {
            state.calls.push(model);
            state.onCount();
            return { upper: Buffer.byteLength(s), revision: "bytes" };
        },
        remoteConsent: { version: "yes", currentVersion: () => state.consent },
    }));
    const routes = profiles.map(({ endpoint, model }) => ({
        id: model,
        endpoint,
        model,
        modelVersion: model + "-v2",
        tasks: model === "small" ? ["summary" as const] : ["summary" as const, "reasoning" as const],
    }));
    const modelRouting = { scope, currentScope: () => state.scope, routes };
    return { app: createContextOrchestrator(profiles, { modelRouting }), profiles, modelRouting, state };
}
test("M18 no route by default and zero metering for deterministic work", () => {
    const { app, profiles, state } = fixture();
    assert.equal(createContextOrchestrator(profiles).route(request), null);
    for (const task of ["literal", "count"] as const)
        assert.deepEqual(app.route({ task }), { kind: "tool", task, maxMicroUsd: 0 });
    assert.deepEqual(state.calls, []);
});
test("M18 binds the least-cost eligible model to exact bytes, output, margin and immutable versions", () => {
    const { app, profiles, modelRouting } = fixture();
    const small = candidate("small");
    const cap = 2 * Buffer.byteLength(small.body) + 30;
    modelRouting.routes[0].modelVersion = "changed";
    profiles[0].pricesUsdPerMillion = undefined;
    const result = app.route({ ...request, maxMicroUsd: cap });
    assert.deepEqual(result, {
        kind: "model",
        id: "small",
        modelVersion: "small-v2",
        priceVersion: "v1",
        remote: false,
        request: createHash("sha256").update(small.body).digest("hex"),
        maxMicroUsd: cap,
    });
    assert.ok(Object.isFrozen(result));
    assert.equal(app.route({ ...request, maxMicroUsd: cap - 1 }), null);
    const reasoning = app.route({ ...request, task: "reasoning" });
    assert.ok(reasoning?.kind === "model" && reasoning.id === "large");
    for (const c of [
        candidate("unknown"),
        candidate("small", "x".repeat(65)),
        { id: "large", body: small.body },
        candidate("unregistered"),
    ])
        assert.equal(app.route({ ...request, candidates: [c] }), null);
    assert.equal(app.route({ ...request, candidates: Array(9).fill(small) }), null);
    assert.equal(app.route({ ...request, candidates: [small, small] }), null);
});
test("M18 no silent remote fallback, current consent and credential screen before counting", () => {
    const { app, state } = fixture();
    const cloud = candidate("cloud");
    const ask = { ...request, candidates: [cloud], remote: "cloud" };
    assert.equal(app.route({ ...request, candidates: [cloud] }), null);
    assert.equal(app.route({ ...ask, candidates: [candidate("small", "x".repeat(200)), cloud] }), null);
    assert.equal(app.route({ ...ask, candidates: [candidate("cloud", "Bearer synthetic12345")] }), null);
    state.consent = "revoked";
    assert.equal(app.route(ask), null);
    assert.deepEqual(state.calls, []);
    state.consent = "yes";
    const result = app.route(ask);
    assert.ok(result?.kind === "model" && result.remote);
    assert.doesNotMatch(JSON.stringify(result), /hello|provider|http/);
    state.onCount = () => {
        state.consent = "revoked";
    };
    assert.equal(app.route(ask), null);
});
test("M18 never reuses decisions across scope changes, foreign orchestrators or host failures", () => {
    const { app, state, profiles, modelRouting } = fixture();
    const other = fixture().app;
    other.run(() => assert.equal(app.route(request), null));
    assert.deepEqual(state.calls, []);
    state.onCount = () => {
        state.scope = Symbol();
    };
    assert.equal(app.route(request), null);
    assert.equal(state.calls.length, 1);
    assert.equal(app.route({ task: "literal" }), null);
    assert.equal(
        createContextOrchestrator(profiles, {
            modelRouting: {
                ...modelRouting,
                currentScope() {
                    throw Error("PRIVATE");
                },
            },
        }).route(request),
        null,
    );
    assert.throws(
        () =>
            createContextOrchestrator(profiles, {
                modelRouting: { ...modelRouting, routes: [...modelRouting.routes, modelRouting.routes[0]] },
            }),
        /PROVIDER_LIMIT/,
    );
});

test("M18 fractional tariff ceilings round up, equal costs preserve preferences, extreme prices never wrap", () => {
    const { profiles, modelRouting } = fixture();
    const prices = { version: "v1", input: 0.000001, cacheRead: 0, cacheWrite: 0, output: 0 };
    for (const profile of profiles) profile.pricesUsdPerMillion = prices;
    const app = createContextOrchestrator(profiles, { modelRouting });
    assert.equal(app.route({ ...request, maxMicroUsd: 0 }), null);
    for (const candidates of [request.candidates, [...request.candidates].reverse()]) {
        const result = app.route({ ...request, maxMicroUsd: 1, candidates });
        assert.ok(result?.kind === "model" && result.id === candidates[0].id);
        assert.equal(result.maxMicroUsd, 1);
    }
    for (const profile of profiles) {
        profile.window = profile.maxInput = Number.MAX_SAFE_INTEGER;
        profile.pricesUsdPerMillion = { ...prices, cacheRead: 1e6 };
        profile.count = () => ({ upper: Number.MAX_SAFE_INTEGER - 100 });
    }
    assert.equal(
        createContextOrchestrator(profiles, { modelRouting }).route({
            ...request,
            maxMicroUsd: Number.MAX_SAFE_INTEGER,
        }),
        null,
    );
});
test("M18 exact window boundary accepts only the pinned counter and never records a receipt", () => {
    const { profiles, modelRouting } = fixture();
    let input = 115;
    let revision = "bytes";
    profiles[0].count = () => ({ upper: input, revision });
    const app = createContextOrchestrator(profiles, { modelRouting, budgetMetrics: true });
    const ask = { ...request, candidates: [candidate("small")] };
    const before = app.budgetStats;
    assert.equal(app.route(ask)?.kind, "model");
    input++;
    assert.equal(app.route(ask), null);
    input--;
    revision = "new";
    assert.equal(app.route(ask), null);
    assert.deepEqual(app.budgetStats, before);
});
