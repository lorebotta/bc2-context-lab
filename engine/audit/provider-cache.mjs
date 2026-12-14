// Hermetic packaged comparison. Use fresh processes and fresh XDG roots.
// The server is a synthetic loopback fixture. No cache hit is inferred.
import "./preload-local.mjs";
import "../tests/preload-test-env.mjs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function run(enabled) {
    process.env.NODE_ENV = "test";
    const { defaultConfig } = await import("acp-kernel");
    const { createContextOrchestrator } = await import("../dist/index.js");
    const sent = [];
    const previous = new Map();
    const replies = [null, 0, 800, 400];
    const provider = createServer(async (req, res) => {
        const parts = [];
        for await (const part of req) parts.push(part);
        const data = Buffer.concat(parts);
        const parsed = JSON.parse(data.toString());
        const history = parsed.messages;
        const list = JSON.stringify(history);
        const before = previous.get("chat");
        const same = before !== undefined && list.startsWith(before.slice(0, -1) + ",");
        const cached = replies[sent.length % 4];
        sent.push({ hash: sha(data), bytes: data.length, messages: history.length, historyAppend: same, cached });
        previous.set("chat", list);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
            JSON.stringify({
                id: "answer",
                object: "chat.completion",
                model: "bc2-test",
                choices: [{ index: 0, message: { role: "assistant", content: "answer" }, finish_reason: "stop" }],
                usage: {
                    prompt_tokens: 1000,
                    completion_tokens: 2,
                    ...(cached === null ? {} : { prompt_tokens_details: { cached_tokens: cached } }),
                },
            }),
        );
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const origin = "http://127.0.0.1:" + provider.address().port;
    const path = "/v1/chat/completions";
    const scope = {};
    const app = createContextOrchestrator(
        [
            {
                endpoint: origin + path,
                model: "bc2-test",
                wire: "openai",
                revision: "test",
                pricesUsdPerMillion: { version: "probe", input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 4 },
                window: 524288,
                maxInput: 500000,
                maxOutput: 2048,
                margin: 20,
                count: () => ({ upper: 5000 }),
            },
        ],
        enabled ? { providerCacheMetrics: { currentScope: () => scope } } : {},
    );
    let proxy;
    try {
        proxy = await app.listen({
            port: 0,
            host: "127.0.0.1",
            upstream: origin,
            routes: { [origin]: { models: { "bc2-test": { context: 524288 } } } },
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
        const messages = [{ role: "system", content: "static header 🦀" }];
        for (let i = 0; i < 8; i++) {
            messages.push({ role: "user", content: "request " + i + " test".repeat(120) });
            const r = await fetch("http://127.0.0.1:" + proxy.address().port + "/bili/" + origin + path, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": "bc2-cache-case" },
                body: JSON.stringify({
                    model: "bc2-test",
                    messages,
                    stream: false,
                    max_tokens: 512,
                    temperature: i < 4 ? 0 : 1,
                }),
            });
            assert.equal(r.status, 200);
            const result = await r.json();
            assert.equal(result.choices[0].message.content, "answer");
            messages.push({ role: "assistant", content: "answer" });
        }
        assert.equal(sent.length, 8);
        return { sent, metrics: app.providerCacheStats, cost: app.providerCostUsd };
    } finally {
        proxy?.close();
        proxy?.closeAllConnections();
        provider.close();
        provider.closeAllConnections();
    }
}
if (process.argv[2]) {
    const trial = await run(process.argv[2] === "on");
    process.stdout.write("BC2-PROBE " + JSON.stringify(trial) + "\n");
} else {
    const arms = [];
    for (const mode of ["off", "on"]) {
        const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), mode], {
            encoding: "utf8",
            timeout: 30000,
        });
        assert.equal(child.status, 0, child.stderr.slice(-500));
        const line = child.stdout.split(/\r?\n/).find((s) => s.startsWith("BC2-PROBE "));
        assert.ok(line);
        arms.push(JSON.parse(line.slice(10)));
    }
    assert.deepEqual(arms[0].sent, arms[1].sent);
    assert.equal(arms[0].metrics, undefined);
    assert.equal(arms[0].cost, undefined);
    assert.deepEqual(arms[1].cost, {
        version: "probe",
        receipts: 6,
        inputTokens: 6000,
        outputTokens: 12,
        input: "0.0036",
        cacheRead: "0.00024",
        cacheWrite: "0",
        output: "0.000048",
        total: "0.003888",
    });
    const s = arms[1].metrics;
    assert.deepEqual(
        [s.attempts, s.receipts, s.inputTokens, s.readReports, s.inputWithReadReport, s.readHits, s.readTokens],
        [8, 8, 8000, 6, 6000, 4, 2400],
    );
    const result = {
        node: process.version,
        source: sha(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n")),
        arms,
    };
    writeFileSync("audit/provider-cache.json", JSON.stringify(result, null, 2) + "\n");
    process.stdout.write(JSON.stringify(s) + "\n");
}
