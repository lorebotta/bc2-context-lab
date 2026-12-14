import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.js";
import type { ProxyOptions } from "../src/config.js";
import { SessionStore, _setStoreForTest } from "../src/persist.js";
import { _setForTest as registry } from "../src/registry.js";
import { responsesToCore } from "acp-kernel/wire";
import { extractResponsesWireIds } from "../src/identity-codex.js";
import { buildVisibilityMarker } from "../src/loop/core.js";
import { stripRawStage } from "../src/marker/engine.js";
import { incomingCoreMessages } from "../src/fork-adoption.js";
import { responsesBodyToCore } from "../src/agent/fork-adopt.js";

const report = buildVisibilityMarker("acp_status", "ACTIVE SURFACE: test\nCONTEXT BREAKDOWN\n0 tool");
const echo = (text = report) => ({
    type: "message", role: "assistant", content: [{ type: "output_text", text }],
    internal_chat_message_metadata_passthrough: { turn_id: "turn", content_item_kinds: ["unknown"] },
});
const user = { type: "message", role: "user", id: "msg_u", content: "Remember the decision" };
const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "bc2_remember",
    namespace: "mcp__bc2_memory", arguments: JSON.stringify({ text: report }) };
const result = { type: "function_call_output", id: "fco_1", call_id: "call_1", output: report };

test("Codex status echo must not break host identity on the next Responses tool turn", () => {
    const body = { model: "test", input: [user, echo(), call, result] };
    const expected = structuredClone([user, call, result]);
    const fork = incomingCoreMessages("responses", body);
    const agent = responsesBodyToCore(body);
    const counts = stripRawStage(body, "responses");
    assert.equal(counts.statusBodies, 1);
    const { msgs } = responsesToCore(body);
    assert.deepEqual(extractResponsesWireIds(body.input, msgs), ["msg_u", "fc_1", "fco_1"]);
    assert.deepEqual(body.input, expected);
    assert.deepEqual(fork?.map(m => m.id), msgs.map(m => m.id));
    assert.deepEqual(agent?.map(m => m.id), msgs.map(m => m.id));
    assert.equal(stripRawStage(body, "responses").statusBodies, 0);
    assert.deepEqual(body.input, expected);
});

test("only empty, unpinned display echoes may disappear", () => {
    for (const item of [
        echo(report + "Real answer"), echo("Original answer"), echo(" "),
        { ...echo(), id: "msg_host" }, { ...echo(), signature: "signed" },
        { ...echo(), content: [...echo().content, { type: "output_image", data: "asset" }] },
        { ...echo(), content: [{ type: "output_text", text: report, annotations: [{ id: "citation" }] }] },
        { ...echo(), content: [{ type: "reasoning", text: report, signature: "signed" }] },
        { ...echo(), role: "user" }, { ...echo(), internal_chat_message_metadata_passthrough: { extra: 1 } },
    ]) {
        const body = { input: [user, item, call, result] };
        stripRawStage(body, "responses");
        assert.equal(body.input.length, 4);
        assert.equal(body.input[1], item);
    }
    for (const fields of [{ biliMsgIds: ["a", "b", "c", "d"] }, { biliLedgerSeqs: [1, 2, 3, 4] }]) {
        const body = { input: [user, echo(), call, result], ...fields };
        stripRawStage(body, "responses");
        assert.equal(body.input.length, 4);
    }
});

test("a real assistant turn with no id still blocks the entire identity lift", () => {
    const body = { model: "test", input: [user, echo(report + "Original answer"), call, result] };
    stripRawStage(body, "responses");
    assert.ok(JSON.stringify(body.input[1]).includes("Original answer"));
    assert.equal(extractResponsesWireIds(body.input, responsesToCore(body).msgs), undefined);
});

test("aligned positions survive when the caller already extracted the id fields", () => {
    const body = { input: [user, echo(), call, result] };
    stripRawStage(body, "responses", true);
    assert.equal(body.input.length, 4);
    assert.equal(body.input[2], call);
    assert.equal(body.input[3], result);
});

test("many replayed status items leave real messages in their original order", () => {
    const keep = Array.from({length: 2048}, (_, i) => ({...user, id: "msg_" + i}));
    const body = { input: keep.flatMap(item => [echo(), item]) };
    assert.equal(stripRawStage(body, "responses").statusBodies, keep.length);
    assert.deepEqual(body.input, keep);
});

test("Responses HTTP records the paired tool ids and refuses an idless answer atomically", { timeout: 15000 }, async t => {
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    registry({});
    const store = new SessionStore({ dir: mkdtempSync(join(tmpdir(), "bc2-tool-echo-")), enabled: true });
    _setStoreForTest(store);
    t.after(() => store.closeQuietlyAsync());
    const sent: { input: Record<string, unknown>[] }[] = [];
    const provider = createServer(async (req, res) => {
        const parts = [];
        for await (const chunk of req) parts.push(chunk);
        sent.push(JSON.parse(Buffer.concat(parts).toString()));
        res.writeHead(200, { "content-type": "text/event-stream" });
        const response = { id: "resp_test", status: "completed", output: [], usage: { input_tokens: 200, output_tokens: 1 } };
        res.end("event: response.completed\ndata: " + JSON.stringify({ type: "response.completed", response }) + "\n\n");
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    t.after(() => { provider.close(); provider.closeAllConnections(); });
    const origin = "http://127.0.0.1:" + (provider.address() as AddressInfo).port;
    const model = "test-echo";
    const proxy = await startServer({
        port: 0, host: "127.0.0.1", upstream: origin,
        routes: { [origin]: { models: { [model]: { context: 120000 } } } },
        modelContextLimit: 120000, kernelConfig: defaultConfig(120000),
        compress: { injectTool: true, injectNudge: false }, sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, autoUpdate: false, promptCache: { routing: "auto" },
        compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null, updateTag: "latest",
        autoRestartOnUpdate: false, advisoryCheck: false, releaseNotesCheck: false, mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    t.after(() => { proxy.close(); proxy.closeAllConnections(); });
    const url = "http://127.0.0.1:" + (proxy.address() as AddressInfo).port + "/bili/" + origin + "/v1/responses";
    const id = "tool-status-replay";
    async function send(input: unknown[]) {
        const res = await fetch(url, {
            method: "POST", headers: { "content-type": "application/json", "x-acp-session": id },
            body: JSON.stringify({ model, input, stream: true }), signal: AbortSignal.timeout(6000),
        });
        await res.text();
        return res;
    }
    assert.equal((await send([user])).status, 200);
    assert.equal((await send([user, echo(), call, result])).status, 200);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].input.find(x => x.type === "function_call")?.arguments, call.arguments);
    const ledger = store.egressOpLogStore()!;
    const rows = ledger.egressStateView(id);
    assert.deepEqual(rows.filter(r => r.role !== "system").map(r => r.msgid), ["msg_u", "fc_1", "fco_1"]);
    const seq = ledger.egressStateMaxSeq(id);
    const rejected = await send([user, echo("Real answer"), call, result]);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.headers.get("x-bili-env-fault"), "egress_identity");
    assert.equal(sent.length, 2);
    assert.equal(ledger.egressStateMaxSeq(id), seq);
    assert.deepEqual(ledger.egressStateView(id), rows);
});
