import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rmrf } from "./tmp-rm.ts";

process.env.NODE_ENV = "test";

// Set before the dynamic imports below: context-window.ts freezes
// LAUNCHER_MODEL_MAX_OUTPUTS at module load (mirrors LAUNCHER_MODEL_WINDOWS).
process.env.BILI_LAUNCHER_MODEL_MAX_OUTPUTS = JSON.stringify({
    "headroom-launch-model": 80_000,
    "headroom-rank-model": 10_000,
    ["__proto__"]: 128,
});
process.env.BILI_LAUNCHER_MODEL_WINDOWS = JSON.stringify({ ["__proto__"]: 1024 });

const { collectModelMaxOutputs, collectModelWindows, parseCodebuddyModelsJson, parseCodexToml, parseOmpYaml, parseOpencodeProviders, readPiConfig } = await import("../src/client-config.ts");
const { launcherMaxOutput, launcherContextWindow, parseLauncherModelMaxOutputs, parseLauncherModelWindows } = await import("../src/server/context-window.ts");

for (const parse of [parseLauncherModelWindows, parseLauncherModelMaxOutputs]) {
    test(`${parse.name}: truncate to a positive safe token count or discard`, () => {
        const raw = '{"tiny":0.5,"huge":9007199254740992,"overflow":1e400,"text":"3","ok":1.5,"max":9007199254740991}';
        assert.deepEqual(parse(raw), { ok: 1, max: Number.MAX_SAFE_INTEGER });
    });
}

test("launcher: absent model names never read inherited properties", () => {
    for (const id of ["constructor", "toString", "hasOwnProperty"]) {
        assert.equal(launcherContextWindow(id), undefined);
        assert.equal(launcherMaxOutput(id), undefined);
    }
});

test("launcher: an explicit __proto__ is an ordinary model id", () => {
    assert.equal(launcherContextWindow("__proto__"), 1024);
    assert.equal(launcherMaxOutput("__proto__"), 128);
});

test("launcher: collect only usable maxima including names shared with Object.prototype", () => {
    const config = { codex: { providers: {}, modelWindows: [
        { id: "__proto__", contextWindow: 16, maxOutput: 8 },
        { id: "constructor", contextWindow: 32, maxOutput: 4 },
        { id: "constructor", contextWindow: 12, maxOutput: 6 },
        { id: "m", contextWindow: 7.5, maxOutput: 2.5 },
        { id: "m", contextWindow: Infinity, maxOutput: Number.MAX_SAFE_INTEGER + 1 },
    ] } };
    for (const scope of [undefined, "codex"] as const) {
        assert.deepEqual(collectModelWindows(config, scope), { ["__proto__"]: 16, constructor: 32, m: 7 });
        assert.deepEqual(collectModelMaxOutputs(config, scope), { ["__proto__"]: 8, constructor: 6, m: 2 });
    }
});

test("client config: omit unusable windows and keep valid windows with unusable output", () => {
    const parsed = parseOpencodeProviders({ provider: { p: { options: { baseURL: "http://127.0.0.1:8199/v1" }, models: {
        tiny: { limit: 0.1 },
        huge: { limit: Number.MAX_SAFE_INTEGER + 1 },
        normal: { limit: { context: 25.9, output: 0.9 } },
        large: { limit: { context: 60, output: 1e30 } },
    } } } });
    assert.deepEqual(parsed.providers?.p?.models, [{ id: "normal", contextWindow: 25 }, { id: "large", contextWindow: 60 }]);
});

test("parseCodexToml: model_max_output_tokens rides the window entry (#971)", () => {
    const cfg = parseCodexToml([
        "model = \"gpt-5.1\"",
        "model_context_window = 272000",
        "model_max_output_tokens = 128000",
    ].join("\n"));
    assert.equal(cfg.model, "gpt-5.1");
    assert.equal(cfg.maxOutput, 128000);
    assert.deepEqual(cfg.modelWindows, [{ id: "gpt-5.1", contextWindow: 272000, maxOutput: 128000 }]);
});

test("parseCodexToml: no output key → window-only entry (unchanged)", () => {
    const cfg = parseCodexToml("model = \"gpt-5.1\"\nmodel_context_window = 272000\n");
    assert.equal(cfg.maxOutput, undefined);
    assert.deepEqual(cfg.modelWindows, [{ id: "gpt-5.1", contextWindow: 272000 }]);
});

test("readPiConfig: models[].maxTokens completes the entry (#971)", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cfg-"));
    try {
        fs.writeFileSync(path.join(home, "models.json"), JSON.stringify({
            providers: {
                sglang: {
                    baseUrl: "http://127.0.0.1:8199/v1",
                    models: [
                        { id: "qwen3.8-27b", contextWindow: 262144, maxTokens: 32768 },
                        { id: "qwen-no-out", contextWindow: 131072 },
                    ],
                },
            },
        }));
        const cfg = readPiConfig(home);
        assert.deepEqual(cfg.providers.sglang?.models, [
            { id: "qwen3.8-27b", contextWindow: 262144, maxOutput: 32768 },
            { id: "qwen-no-out", contextWindow: 131072 },
        ]);
    } finally {
        rmrf(home);
    }
});

test("parseOmpYaml: maxTokens at model-entry depth completes the entry (#971)", () => {
    const yml = [
        "providers:",
        "  sglang:",
        "    baseUrl: http://127.0.0.1:8199/v1",
        "    models:",
        "      - id: qwen3.8-27b",
        "        contextWindow: 262144",
        "        maxTokens: 32768",
        "      - id: other-model",
        "        contextWindow: 131072",
    ].join("\n");
    const cfg = parseOmpYaml(yml);
    assert.deepEqual(cfg.providers?.sglang?.models, [
        { id: "qwen3.8-27b", contextWindow: 262144, maxOutput: 32768 },
        { id: "other-model", contextWindow: 131072 },
    ]);
});

test("parseOpencodeProviders: limit object shape {context, output} (#971)", () => {
    const cfg = parseOpencodeProviders({
        provider: {
            sglang: {
                options: { baseURL: "http://127.0.0.1:8199/v1" },
                models: {
                    "qwen3.8-27b": { limit: { context: 262144, output: 32768 } },
                    legacy: { limit: 131072 },
                },
            },
        },
    });
    assert.deepEqual(cfg.providers?.sglang?.models, [
        { id: "qwen3.8-27b", contextWindow: 262144, maxOutput: 32768 },
        { id: "legacy", contextWindow: 131072 },
    ]);
});

test("parseCodebuddyModelsJson: maxOutputTokens completes the entry (#971)", () => {
    const parsed = parseCodebuddyModelsJson([
        { id: "m1", url: "http://127.0.0.1:8199/v1", maxInputTokens: 262144, maxOutputTokens: 32768 },
        { id: "m2", url: "http://127.0.0.1:8199/v1", maxInputTokens: 131072 },
    ]);
    assert.deepEqual(parsed.models, [
        { id: "m1", contextWindow: 262144, maxOutput: 32768 },
        { id: "m2", contextWindow: 131072 },
    ]);
});

test("collectModelMaxOutputs: reduces every source to id → maxOutput, scoped", () => {
    const config = {
        pi: { providers: { p: { models: [{ id: "pi-m", contextWindow: 1, maxOutput: 111 }] } } },
        omp: { providers: { o: { models: [{ id: "omp-m", contextWindow: 1, maxOutput: 222 }] } } },
        opencode: { providers: { oc: { models: [{ id: "oc-m", contextWindow: 1, maxOutput: 333 }] } } },
        codex: { modelWindows: [{ id: "codex-m", contextWindow: 1, maxOutput: 444 }] },
        codebuddy: { models: [{ id: "cb-m", contextWindow: 1, maxOutput: 555 }] },
    };
    assert.deepEqual(collectModelMaxOutputs(config as never), { "pi-m": 111, "omp-m": 222, "oc-m": 333, "codex-m": 444, "cb-m": 555 });
    assert.deepEqual(collectModelMaxOutputs(config as never, "pi"), { "pi-m": 111 });
    // window-only entries contribute nothing
    const windowOnly = { pi: { providers: { p: { models: [{ id: "x", contextWindow: 5 }] } } } };
    assert.deepEqual(collectModelMaxOutputs(windowOnly as never), {});
});

test("parseLauncherModelMaxOutputs: JSON shape, junk tolerated", () => {
    assert.deepEqual(parseLauncherModelMaxOutputs(JSON.stringify({ a: 100, b: 50.5, c: -1, d: "x" })), { a: 100, b: 50 });
    assert.deepEqual(parseLauncherModelMaxOutputs("not json"), {});
    assert.deepEqual(parseLauncherModelMaxOutputs(undefined), {});
    assert.equal(launcherMaxOutput("headroom-launch-model"), 80_000);
    assert.equal(launcherMaxOutput("nope"), undefined);
});
