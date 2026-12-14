import test from "node:test";
import assert from "node:assert/strict";
import { ACP_STATUS_OPEN, ACP_STATUS_CLOSE, ACP_TEXT_OPEN, ACP_TEXT_CLOSE, createCore, type Config } from "acp-kernel";
import { withFetchTransport } from "../src/fetch-transport.ts";
import { compressLoopResponsesJson } from "../src/compress-loop-responses.ts";
import { getSession } from "../src/session.ts";
import { stripResponsesText } from "../src/loop/tag-echo-filter.ts";

const status = ACP_STATUS_OPEN + ACP_STATUS_CLOSE;
const compress = ACP_TEXT_OPEN + '{"content":[]}' + ACP_TEXT_CLOSE;
const part = (text: string) => ({ type: "output_text", text });
const msg = (id: string, ...content: unknown[]) => ({ type: "message", role: "assistant", id, content });
const tool = (name: string) => ({ type: "function_call", id: "fc_" + name, call_id: "call_" + name, name, arguments: "{}" });
const host = tool("host");
const native = { ...tool("compress"), arguments: '{"content":[]}' };
const cited = { ...part("Paris"), annotations: [{ type: "url_citation", start_index: 0, end_index: 5, url: "https://example.invalid", title: "City" }] };
let sequence = 0;
async function run(output: unknown[], markers = false) {
    const requests: Record<string, unknown>[] = [];
    const log: string[] = [];
    const ctx = {
        core: createCore(), config: { modelContextLimit: 200000 } as Config, messages: [],
        session: getSession("json-parts-" + (++sequence)), textProtocol: true, visibilityMarkers: markers,
        log: (msg: string) => log.push(msg),
    };
    const result = await withFetchTransport(async (_url, init) => {
        requests.push(JSON.parse(String(init.body)));
        return Response.json({ id: "after", status: "completed", output: [] });
    }, () => compressLoopResponsesJson(
        { id: "initial", status: "completed", output: structuredClone(output) },
        ctx, { model: "synthetic", input: "Keep my question 你好" },
        { url: "http://127.0.0.1:9/v1/responses", headers: {} },
    ));
    const actions = log.map(s => s.match(/responses JSON (\w+)/)?.[1]).filter(Boolean);
    return { result, requests, actions };
}

test("mixed response keeps annotated parts, messages and the host tool in place", async () => {
    const first = msg("a", part("before" + status), cited);
    const last = msg("b", part("after"));
    const { result, actions, requests } = await run([first, host, last]);
    assert.deepEqual(result.output, [msg("a", part("before"), cited), host, last]);
    assert.deepEqual(actions, ["acp_status"]);
    assert.equal(requests.length, 0);
});

test("no command is assembled across separate output items or content parts", async () => {
    for (let split = 1; split < status.length; split++) {
        const a = part(status.slice(0, split)), b = part(status.slice(split));
        for (const items of [[msg("a", a, b)], [msg("a", a), host, msg("b", b)]]) {
            const { result, actions } = await run(items);
            assert.deepEqual(actions, []);
            // The upstream echo filter removes some truncated tag suffixes.
            const filtered = stripResponsesText({ output: structuredClone(items) });
            assert.deepEqual(result.output, filtered.output);
        }
    }
});

test("a quoted example with citation offsets and a non-assistant item stay inert", async () => {
    const quoted = { ...cited, text: "Paris " + status };
    const items = [msg("a", quoted), { ...msg("b", part(status)), role: "user" }];
    const { result, actions } = await run(items);
    assert.deepEqual(actions, []);
    assert.deepEqual(result.output, items);
});

test("refusals and opaque parts remain in the client response alongside local calls", async () => {
    const refusal = { type: "refusal", refusal: "cannot comply" };
    const opaque = { type: "extra", data: [1, 2, 3] };
    const thought = { type: "reasoning", summary: [part(status)], encrypted_content: "opaque" };
    const items = [thought, msg("a", part("ok" + compress), refusal, opaque)];
    const { result, actions, requests } = await run(items);
    assert.deepEqual(actions, ["compress"]);
    assert.deepEqual(result.output, [thought, msg("a", part("ok"), refusal, opaque)]);
    assert.equal(requests.length, 0);
});

test("mixed native and textual tools execute in response order and are consumed exactly once", async () => {
    const items = [msg("a", part(status)), native, host, tool("acp_status")];
    const { result, actions, requests } = await run(items);
    assert.deepEqual(actions, ["acp_status", "compress", "acp_status"]);
    assert.deepEqual(result.output, [msg("a", part("")), host]);
    assert.equal(requests.length, 0);
});

test("a custom call survives a mutating trigger with no upstream replay", async () => {
    const custom = { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "edit", input: "data" };
    const { result, requests, actions } = await run([msg("a", part(compress)), custom], true);
    assert.equal(requests.length, 0);
    assert.deepEqual(actions, ["compress"]);
    const items = result.output as Array<Record<string, unknown>>;
    assert.deepEqual(items.at(-1), custom);
    assert.match(JSON.stringify(items.at(-2)), /ACP/);
});

test("no replay can swallow a host call with missing name or a pending approval", async () => {
    for (const item of [{ ...host, name: "" }, { type: "mcp_approval_request", id: "apr_1" },
        { type: "computer_call", call_id: "click_1", action: { type: "wait" } }]) {
        const { result, requests } = await run([item, native]);
        assert.equal(requests.length, 0);
        assert.deepEqual(result.output, [item]);
    }
});

test("string input and visible assistant parts retain their boundaries during replay", async () => {
    const { requests, actions } = await run([msg("a", part("one"), part("two" + compress)), msg("b", part("three"))]);
    assert.equal(requests.length, 1);
    assert.deepEqual(actions, ["compress"]);
    assert.deepEqual(requests[0].input, [
        { type: "message", role: "user", content: "Keep my question 你好" },
        { type: "message", role: "assistant", content: [part("one"), part("two")] },
        { type: "message", role: "assistant", content: [part("three")] },
    ]);
});
