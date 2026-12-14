import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { defaultConfig } from "acp-kernel";
import { createContextOrchestrator } from "../src/index.js";
import type { ProxyOptions } from "../src/config.js";
import { _setForTest as registry } from "../src/registry.js";
import { _resetStoreForTest } from "../src/persist.js";
import { _resetSessionsForTest } from "../src/session.js";

const privateId = "PRIVATE_INTERNAL_CALL_294";
const model = "bc2-test";
const reply = (wire: string, initial: boolean) => wire === "anthropic"
    ? { id: "m", type: "message", role: "assistant", model, stop_reason: initial ? "tool_use" : "end_turn",
        content: initial ? [{ type: "tool_use", id: privateId, name: "acp_status", input: {} }] : [{ type: "text", text: "answer" }] }
    : { id: "r", object: "response", model, status: "completed", output: initial
        ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: privateId }] },
            { type: "function_call", id: "fc", name: "compress", arguments: '{"content":[]}', call_id: "call_1" }]
        : [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] }] };

for (const wire of ["anthropic", "responses"] as const) {
    for (const mode of ["budget", "rejection", "invalid", "array", "transient", "ok", "plain"] as const) {
        test(wire + " JSON continuation " + mode, { timeout: 15000 }, async t => {
            _resetSessionsForTest();
            _resetStoreForTest();
            registry({});
            const seen: string[] = [];
            const measured: string[] = [];
            const upstream = createServer(async (req, res) => {
                const parts: Buffer[] = [];
                for await (const part of req) parts.push(part);
                seen.push(Buffer.concat(parts).toString("utf8"));
                res.setHeader("content-type", "application/json");
                if (mode === "plain") return res.end("plain response");
                if (seen.length === 1) return res.end(JSON.stringify(reply(wire, true)));
                if (mode === "invalid") return res.end('{"partial":');
                if (mode === "array") return res.end('["PRIVATE_ARRAY"]');
                if (mode === "rejection" || mode === "transient") {
                    res.statusCode = mode === "rejection" ? 400 : 503;
                    return res.end(JSON.stringify({ error: { message: "PRIVATE_REJECTION" } }));
                }
                res.end(JSON.stringify(reply(wire, false)));
            });
            upstream.listen(0, "127.0.0.1");
            await once(upstream, "listening");
            t.after(() => {
                upstream.close(); upstream.closeAllConnections();
                _resetSessionsForTest(); _resetStoreForTest();
            });
            const origin = "http://127.0.0.1:" + (upstream.address() as AddressInfo).port;
            const endpoint = origin + (wire === "anthropic" ? "/v1/messages" : "/v1/responses");
            const app = createContextOrchestrator([{
                endpoint, wire, model, revision: "json", window: 262144, maxInput: 262144, maxOutput: 32768, margin: 0,
                count: body => {
                    measured.push(body);
                    return { upper: mode === "budget" && body.includes(privateId) ? 300000 : 1000 };
                },
            }]);
            const proxy = await app.listen({
                port: 0, host: "127.0.0.1", upstream: origin, routes: { [origin]: {
                    models: { [model]: { context: 524288 } }, ...(wire === "responses" ? { compressProtocol: "marker" } : {}),
                } },
                modelContextLimit: 524288, kernelConfig: defaultConfig(524288),
                compress: { injectTool: true, injectNudge: true }, sessionHeader: "x-acp-session", log: false, debug: false,
                passthrough: false, autoUpdate: false, compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
                autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
                promptCache: { routing: "auto" }, mitm: { enabled: false, domains: [] },
            } as ProxyOptions);
            await once(proxy, "listening");
            t.after(() => { proxy.close(); proxy.closeAllConnections(); });
            const url = "http://127.0.0.1:" + (proxy.address() as AddressInfo).port + "/bili/" + endpoint;
            const messages = [{ role: "user", content: "Check progress" }];
            const request = wire === "anthropic" ? { max_tokens: 1024, messages } : { max_output_tokens: 1024, input: messages };
            const res = await fetch(url, {
                method: "POST", headers: { "content-type": "application/json", "x-acp-session": "json-" + wire + "-" + mode },
                body: JSON.stringify({ model, stream: false, ...request }), signal: AbortSignal.timeout(10000),
            });
            const body = await res.text();
            assert.equal(seen.length, mode === "budget" || mode === "plain" ? 1 : 2);
            if (mode === "budget") assert.ok(measured.some(x => x.includes(privateId)));
            assert.doesNotMatch(body, /PRIVATE_|acp_status|tool_use|function_call/);
            if (mode === "ok" || mode === "plain") {
                assert.equal(res.status, 200);
                assert.ok(res.headers.has("x-bili-session"));
                if (mode === "plain") assert.equal(body, "plain response");
                else assert.ok(body.includes("answer"));
                return;
            }
            assert.equal(res.status, mode === "budget" ? 413 : mode === "rejection" ? 400 : mode === "transient" ? 503 : 502);
            assert.equal(res.headers.get("x-bili-retryable"), "false");
            const error = JSON.parse(body).error;
            assert.equal(error.retryable, false);
            assert.equal(error.code, mode === "budget" ? "BUDGET_EXCEEDED" : "JSON_CONTINUATION_FAILED");
        });
    }
}
