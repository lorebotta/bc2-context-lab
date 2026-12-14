import { strict as assert } from "node:assert";
import test from "node:test";
import { deploymentMeter, type Deployment } from "../src/bc2/cognitive/deployment-meter.js";
import { _resetForTest, _setForTest, peekRegistryContext } from "../src/registry.js";

const endpoint = "https://local.invalid/v1/responses";
const profile: Deployment = {
    endpoint,
    wire: "responses",
    model: "m",
    revision: "r1",
    window: 10000,
    maxInput: 9000,
    maxOutput: 2000,
    margin: 500,
    count: () => ({ upper: 5000, textEstimate: 4500 }),
};
const body = JSON.stringify({ input: "some text", model: "m", max_output_tokens: 1000 });
test("registry fallback never supplies or expands the experimental deployment limit", (t) => {
    t.after(_resetForTest);
    for (const context of [0, 1000000]) {
        _setForTest({ "relay/m": { limit: { context } } });
        assert.equal(peekRegistryContext("m"), context || undefined);
        assert.throws(() => deploymentMeter([{ ...profile, window: 0 }]), /PROVIDER_LIMIT/);
        assert.equal(deploymentMeter([profile])(endpoint, body)?.limits.window, 10000);
        assert.equal(deploymentMeter([])(endpoint, body), null);
    }
});

test("calibration and learning use one estimate and immutable calibration settings", () => {
    let reads = 0;
    const meter = deploymentMeter([{
        ...profile,
        calibration: {
            calibratedEstimate: 2,
            calibratedEstimateModel: "m",
            calibratedEstimateProvenance: "text-only-v1",
            origin: endpoint,
            revision: profile.revision,
        },
        count(this: Deployment) {
            Reflect.set(this.calibration!, "calibratedEstimate", 1);
            return {
                upper: 5000,
                textOnly: true,
                get textEstimate() { return ++reads === 1 ? 4500 : 1; },
            };
        },
    }]);
    const measured = meter(endpoint, body, { session: {} });
    assert.equal(measured?.input, 9000);
    assert.equal(typeof measured?.observe, "function");
    assert.equal(reads, 1);
});
test("reject route changes, unknown models, incomplete bounds and unsupported output", () => {
    const meter = deploymentMeter([profile]);
    assert.equal(meter(endpoint, body)?.input, 5000);
    for (const url of [endpoint + "?q=x", endpoint + "/", endpoint.replace("local", "other")])
        assert.equal(meter(url, body), null);
    for (const raw of [
        "null",
        "{",
        body.replace('"m"', '"x"'),
        body.replace("1000", "2001"),
        body.replace("1000", "0"),
        body.replace("1000", "null"),
    ])
        assert.equal(meter(endpoint, raw), null);
    assert.throws(() => deploymentMeter([profile, profile]));
    assert.throws(() => deploymentMeter([{ ...profile, endpoint: "https://user:pass@local.invalid/" }]));
    assert.equal(deploymentMeter([{ ...profile, count: () => null }])(endpoint, body), null);
});
test("unused estimates are not read when the calibration revision does not match", () => {
    const meter = deploymentMeter([{
        ...profile,
        calibration: { revision: "other", origin: endpoint, calibratedEstimateModel: "m" },
        count: () => ({ upper: 5000, get textEstimate(): number { throw new Error("unused"); } }),
    }]);
    assert.equal(meter(endpoint, body)?.input, 5000);
});
test("text calibration may raise a known bound but cannot lower it or cross a model, origin or media boundary", () => {
    const calibration = {
        calibratedEstimate: 2,
        calibratedEstimateModel: "m",
        calibratedEstimateProvenance: "text-only-v1",
        origin: endpoint,
        revision: "r1",
    };
    const read = (overrides: Partial<typeof calibration>) =>
        deploymentMeter([{ ...profile, calibration: { ...calibration, ...overrides } }])(endpoint, body);
    assert.equal(read({})?.input, 9000);
    for (const change of [
        { calibratedEstimate: 0.25 },
        { calibratedEstimateModel: "x" },
        { origin: "https://other.invalid" },
        { revision: "r2" },
        { calibratedEstimateProvenance: "legacy" },
    ])
        assert.equal(read(change)?.input, 5000);
    assert.equal(
        deploymentMeter([{ ...profile, calibration, count: () => ({ upper: 7200 }) }])(endpoint, body)?.input,
        7200,
    );
});
test("four wire output reservations and default maximum", () => {
    for (const [wire, fields] of [
        ["openai", { max_completion_tokens: 1100 }],
        ["responses", { max_output_tokens: 1100 }],
        ["anthropic", { max_tokens: 1100 }],
        ["google", { generationConfig: { maxOutputTokens: 1100 } }],
    ] as const) {
        const meter = deploymentMeter([{ ...profile, wire }]);
        assert.equal(meter(endpoint, JSON.stringify({ model: "m", ...fields }))?.limits.output, 1100);
        assert.equal(meter(endpoint, JSON.stringify({ model: "m" }))?.limits.output, 2000);
    }
});
test("Google binds a missing body model only to a literal configured method and model", () => {
    const google = {
        ...profile,
        wire: "google" as const,
        endpoint: "https://local.invalid/v1beta/models/m:generateContent",
    };
    const raw = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "x" }] }] });
    for (const url of [
        google.endpoint,
        google.endpoint.replace(":generateContent", ":streamGenerateContent?alt=sse"),
    ]) {
        const measure = deploymentMeter([{ ...google, endpoint: url }]);
        assert.equal(measure(url, raw)?.input, 5000);
        assert.equal(measure(url, JSON.stringify({ model: "other" })), null);
        assert.equal(measure(url, JSON.stringify({ model: null })), null);
        assert.equal(measure(url.replace("models/m", "models/m2"), raw), null);
        assert.throws(() => deploymentMeter([{ ...google, endpoint: url, model: "other" }]));
    }
    for (const suffix of ["?key=secret", "?alt=sse", "#fragment"]) {
        assert.throws(() => deploymentMeter([{ ...google, endpoint: google.endpoint + suffix }]));
    }
    for (const endpoint of [
        "https://local.invalid/gateway",
        "https://local.invalid/v1beta/models/%6d:generateContent",
    ]) {
        const measure = deploymentMeter([{ ...google, endpoint }]);
        assert.equal(measure(endpoint, raw), null);
    }
});
test("Google output aliases share one cap and mixed aliases fail closed", () => {
    const measure = deploymentMeter([{ ...profile, wire: "google" }]);
    const read = (properties: object) => measure(endpoint, JSON.stringify({ model: "m", ...properties }));
    for (const config of ["generationConfig", "generation_config"]) {
        for (const cap of ["maxOutputTokens", "max_output_tokens"]) {
            assert.equal(read({ [config]: { [cap]: 999 } })?.limits.output, 999);
            assert.equal(read({ [config]: { [cap]: 2001 } }), null);
        }
        assert.equal(read({ [config]: { maxOutputTokens: 5, max_output_tokens: 2001 } }), null);
    }
    assert.equal(read({ generationConfig: { maxOutputTokens: 1 }, generation_config: {} }), null);
    assert.equal(read({ maxOutputTokens: 1 }), null);
    assert.equal(read({ generation_config: null }), null);
});
