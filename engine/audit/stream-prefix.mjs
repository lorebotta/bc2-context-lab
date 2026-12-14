// Run from the fork root after npm run build. No credentials or external providers.
import "./preload-local.mjs";
import "../tests/preload-test-env.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { cpus } from "node:os";
import { fileURLToPath } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const model = "bc2-test";
const paths = {
    openai: "/v1/chat/completions",
    responses: "/v1/responses",
    anthropic: "/v1/messages",
    google: "/v1beta/models/bc2-test:streamGenerateContent?alt=sse",
};
const lanes = ["proxy", "plugin"].flatMap((mode) => Object.keys(paths).map((wire) => mode + "/" + wire));
const prices = { version: "probe", input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 4 };
const answer = "OK_PREFIX_42";
const header = "Static instructions 🦀";
const message = (role, text) => ({ role, content: text });
function payload(wire, warm) {
    const history = [message("user", 'α \\"],} ' + "test ".repeat(120))];
    if (warm) history.push(message("assistant", answer), message("user", "next"));
    if (wire === "google")
        return {
            systemInstruction: { parts: [{ text: header }] },
            contents: history.map(({ role, content }) => ({
                role: role === "assistant" ? "model" : role,
                parts: [{ text: content }],
            })),
            generationConfig: { maxOutputTokens: 512 },
        };
    if (wire === "responses")
        return { model, instructions: header, input: history, stream: true, max_output_tokens: 512 };
    const base = { model, stream: true, max_tokens: 512 };
    if (wire === "anthropic")
        return {
            ...base,
            system: [{ type: "text", text: header, cache_control: { type: "ephemeral" } }],
            messages: history,
        };
    return { ...base, messages: [message("system", header), ...history] };
}

function reply(res, wire, cached) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    function emit(data) {
        if (data.type) res.write("event: " + data.type + "\n");
        res.write("data: " + JSON.stringify(data) + "\n\n");
    }
    if (wire === "openai") {
        emit({
            choices: [{ index: 0, delta: { content: answer }, finish_reason: "stop" }],
            usage: { prompt_tokens: 8000, prompt_tokens_details: { cached_tokens: cached }, completion_tokens: 2 },
        });
        res.write("data: [DONE]\n\n");
    } else if (wire === "responses") {
        emit({ type: "response.output_text.delta", output_index: 0, item_id: "msg_1", delta: answer });
        emit({
            type: "response.completed",
            response: {
                id: "resp_1",
                status: "completed",
                output: [],
                usage: { input_tokens: 8000, input_tokens_details: { cached_tokens: cached }, output_tokens: 2 },
            },
        });
    } else if (wire === "anthropic") {
        emit({
            type: "message_start",
            message: {
                id: "msg_1",
                type: "message",
                role: "assistant",
                model,
                content: [],
                usage: { input_tokens: 8000 - cached, cache_read_input_tokens: cached, cache_creation_input_tokens: 0 },
            },
        });
        emit({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        emit({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } });
        emit({ type: "content_block_stop", index: 0 });
        emit({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } });
        emit({ type: "message_stop" });
    } else {
        emit({
            candidates: [{ index: 0, content: { role: "model", parts: [{ text: answer }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 8000, cachedContentTokenCount: cached, candidatesTokenCount: 2 },
        });
    }
    res.end();
}

function client(url, headers, body) {
    return new Promise((resolve, reject) => {
        const used = process.cpuUsage();
        const start = performance.now();
        const elapsed = () => Math.round((performance.now() - start) * 1000);
        const req = request(
            url,
            {
                method: "POST",
                headers: { ...headers, "content-length": Buffer.byteLength(body) },
                signal: AbortSignal.timeout(6000),
            },
            (res) => {
                let at;
                let text = "";
                res.setEncoding("utf8");
                res.on("data", (chunk) => {
                    text += chunk;
                    if (at === undefined && text.includes(answer)) at = elapsed();
                });
                res.on("error", reject);
                res.on("end", () => {
                    const cpu = process.cpuUsage(used);
                    if (res.statusCode !== 200 || !at)
                        return reject(new Error("Missing answer, HTTP " + res.statusCode));
                    resolve([elapsed(), at, cpu.user + cpu.system, process.memoryUsage.rss()]);
                });
            },
        );
        req.on("error", reject);
        req.end(body);
    });
}

async function run(enabled) {
    process.env.NODE_ENV = "test";
    const { defaultConfig } = await import("acp-kernel");
    const { createContextOrchestrator } = await import("../dist/index.js");
    const sent = [],
        times = [];
    let lane, warm, previous;
    const provider = createServer(async (req, res) => {
        const wire = lane.split("/")[1];
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const data = Buffer.concat(chunks);
        const parsed = JSON.parse(data.toString());
        assert.equal(req.url, paths[wire]);
        const key = wire === "responses" ? "input" : wire === "google" ? "contents" : "messages";
        const history = JSON.stringify(parsed[key]);
        const envelope = JSON.stringify({ ...parsed, [key]: null });
        const append =
            warm && history.startsWith(previous.history.slice(0, -1) + ",") && envelope === previous.envelope;
        previous = { history, envelope };
        sent.push({ lane, append, hash: sha(data), bytes: data.length });
        reply(res, wire, warm ? 5000 : 0);
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const origin = "http://127.0.0.1:" + provider.address().port;
    const scope = {};
    const app = createContextOrchestrator(
        Object.entries(paths).map(([wire, path]) => ({
            endpoint: origin + path,
            wire,
            model,
            revision: "fixture-v1",
            window: 524288,
            maxInput: 500000,
            maxOutput: 2048,
            margin: 20,
            count: () => ({ upper: 5000 }),
            pricesUsdPerMillion: prices,
        })),
        enabled ? { providerCacheMetrics: { currentScope: () => scope } } : {},
    );
    let proxy;
    try {
        proxy = await app.listen({
            port: 0,
            host: "127.0.0.1",
            upstream: origin,
            routes: { [origin]: { models: { [model]: { context: 524288 } } } },
            modelContextLimit: 524288,
            kernelConfig: defaultConfig(524288),
            compress: { injectTool: true, injectNudge: true },
            sessionHeader: "x-acp-session",
            log: false,
            debug: false,
            passthrough: false,
            autoUpdate: false,
            compat: { roles: {} },
            streamErrorShape: "protocol",
            passthroughSource: null,
            autoRestartOnUpdate: false,
            updateTag: "latest",
            advisoryCheck: false,
            releaseNotesCheck: false,
            promptCache: { routing: "auto" },
            mitm: { enabled: false, domains: [] },
        });
        await once(proxy, "listening");
        for (lane of lanes) {
            const [mode, wire] = lane.split("/");
            const url = "http://127.0.0.1:" + proxy.address().port + "/bili/" + origin + paths[wire];
            for (warm of [false, true]) {
                times.push(
                    await client(
                        url,
                        {
                            "content-type": "application/json",
                            "x-acp-session": "prefix-" + mode + "-" + wire,
                            ...(mode === "plugin" ? { "x-bili-plugin": "test-agent" } : {}),
                        },
                        JSON.stringify(payload(wire, warm)),
                    ),
                );
                assert.equal(sent.length, times.length);
            }
        }
        return { sent, times, metrics: app.providerCacheStats, cost: app.providerCostUsd };
    } finally {
        proxy?.close();
        proxy?.closeAllConnections();
        provider.close();
        provider.closeAllConnections();
    }
}

if (process.argv[2]) {
    process.stdout.write("STREAM " + JSON.stringify(await run(process.argv[2] === "on")) + "\n");
} else {
    const pairs = [];
    for (let i = 0; i < 6; i++) {
        const order = i % 2 ? ["on", "off"] : ["off", "on"];
        const pair = { first: order[0] };
        for (const mode of order) {
            const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), mode], {
                encoding: "utf8",
                timeout: 30000,
            });
            assert.equal(child.status, 0, child.stderr.slice(-800));
            const line = child.stdout.split(/\r?\n/).find((s) => s.startsWith("STREAM "));
            pair[mode] = JSON.parse(line.slice(7));
        }
        pairs.push(pair);
    }
    const result = {
        source: sha(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n")),
        build: JSON.parse(readFileSync("dist/build-info.json", "utf8")),
        entry: sha(readFileSync("dist/index.js")),
        node: process.version,
        cpu: cpus()[0].model,
        platform: process.platform,
        arch: process.arch,
        model,
        prices,
        lanes,
        columns: ["wallUs", "answerSeenUs", "cpuUs", "rssBytes"],
        pairs,
    };
    writeFileSync("audit/stream-prefix.json", JSON.stringify(result, null, 2) + "\n");
}
