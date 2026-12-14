import { test } from "node:test";
import assert from "node:assert/strict";
import { assignRefs, createInitialState, createCore, defaultConfig, type CoreMessage } from "acp-kernel";
import { managedEmergencyView } from "../src/bc2/compression/managed-view.js";
import { withWireBudget } from "../src/bc2/wire-budget.js";
import { judgeInboundOutbound } from "../src/invariant-judge.js";
import { buildEgressViewRows } from "../src/storage/egress-record.js";
import type { Prepared } from "../src/server.js";

process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
const config = defaultConfig(100000);
const core = createCore();
const limits = { window: 16000, output: 1000, margin: 500 };
const meter = (_: string, body: string) => ({
    input: body.includes("[truncated for context space]") ? 4000 : 18000,
    limits,
});
const endpoint = () => "https://local.invalid/v1";
const fixture = (protocol: Prepared["protocol"] = "openai") => {
    const messages: CoreMessage[] = Array.from({ length: 8 }, (_, i) => ({
        id: "message-" + i,
        role: i % 2 ? "user" : "assistant",
        contentType: "text",
        text: i === 7 ? "recent".repeat(5000) : i ? "keep-" + i : "x".repeat(45200),
    }));
    const state = createInitialState();
    state.stats.compressionCount = 1;
    state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
    const rows = buildEgressViewRows(messages, undefined).map((row, i) => ({ ...row, rid: i + 1, opSeq: i + 1 }));
    const store = { egressStateView: () => rows, egressStateMaxSeq: () => rows.length };
    const key = protocol === "google" ? "contents" : protocol === "responses" ? "input" : "messages";
    const items = messages.map(({ role, text }) =>
        protocol === "openai"
            ? { role, content: text }
            : protocol === "google"
              ? { role: role === "assistant" ? "model" : "user", parts: [{ text }] }
              : protocol === "responses"
                ? {
                      role,
                      type: "message",
                      content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
                  }
                : { role, content: [{ type: "text", text }] },
    );
    const body = JSON.stringify({ model: "test", [key]: items });
    const request = {
        session: { id: "local", state },
        protocol,
        body,
        processedMessages: messages,
        originalMessages: messages,
        nudge: { compressibleRanges: [{ startRef: "m00001", endRef: "m00004", dangerous: false }] },
    } as unknown as Prepared;
    const abort = new AbortController();
    const invoke = () => managedEmergencyView(request, core, config, endpoint, () => store, abort.signal);
    const run = (count: Parameters<typeof withWireBudget>[0] = meter) => withWireBudget(count, invoke);
    return { abort, state, store, rows, items, key, body, request, messages, invoke, run };
};

for (const protocol of ["openai", "anthropic", "responses", "google"] as const) {
    test(protocol + " clips only verified copies, preserving the judge's directional witness", () => {
        const f = fixture(protocol);
        const snapshot = JSON.stringify(f.request);
        const result = f.run();
        assert.ok(result !== f.request);
        assert.equal(JSON.stringify(f.request) === snapshot, true);
        const parsed = JSON.parse(String(result.body));
        assert.deepEqual(result.parsedBody, parsed);
        const output = parsed[f.key];
        assert.deepEqual(output.slice(1), f.items.slice(1));
        const first = output[0].parts ?? output[0].content;
        const text = typeof first === "string" ? first : first[0].text;
        assert.ok(text.includes("[truncated for context space]"));
        const verdict = judgeInboundOutbound(f.messages, [{ ...f.messages[0], text }, ...f.messages.slice(1)]);
        assert.ok(verdict.ok, JSON.stringify(verdict.violations));
        assert.equal(verdict.exempt?.truncate, 1);
        assert.equal(result.processedMessages[0].text === text, true);
    });
}

test("no activation without scope and explicit digest, or after cancellation", () => {
    const f = fixture();
    assert.ok(f.invoke() === f.request);
    process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST = "0";
    try {
        assert.ok(f.run() === f.request);
    } finally {
        process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST = "1";
    }
    f.abort.abort();
    assert.ok(f.run() === f.request);
});
test("reject missing or stale ledger data, broken links and mismatched stamped positions", () => {
    for (const mode of [
        "missing",
        "corrupt",
        "foreign",
        "id",
        "ref",
        "seq",
        "stale",
        "revision",
        "mismatch",
        "badOp",
        "ambiguous",
        "part",
        "source",
        "duplicate",
        "processed",
        "tag",
    ]) {
        const f = fixture();
        const row = f.rows[0];
        switch (mode) {
            case "missing":
                f.rows.shift();
                break;
            case "corrupt":
                row.bytes = "{";
                break;
            case "foreign":
                row.bytes = row.bytes.replace("message-0", "stray");
                break;
            case "id":
                f.state.messageRefs.byRaw["message-0"] = "m00002";
                break;
            case "ref":
                delete f.state.messageRefs.byRef.m00001;
                break;
            case "seq":
                row.opSeq = 50;
                break;
            case "stale": {
                let seq = 10;
                f.store.egressStateMaxSeq = () => ++seq;
                break;
            }
            case "revision":
                f.store.egressStateView = () => {
                    f.request.session.state = structuredClone(f.state);
                    return f.rows;
                };
                break;
            case "mismatch":
                f.messages[0].ledgerSeq = 5;
                break;
            case "part":
                row.partNum = 1;
                break;
            case "badOp":
                row.opSeq = NaN;
                break;
            case "ambiguous":
                f.rows.push(row);
                break;
            case "source":
                f.request.judgeBaseline = [{ ...f.messages[0], text: "different" }, ...f.messages.slice(1)];
                break;
            case "duplicate":
                f.request.body = JSON.stringify({ messages: [...f.items, f.items[0]] });
                break;
            case "processed":
                f.request.processedMessages = [...f.messages, f.messages[0]];
                break;
            case "tag": {
                const text = '<acp type="text">m00002</acp>\n' + f.messages[0].text;
                f.messages[0].text = text;
                row.bytes = JSON.stringify(f.messages[0]);
                f.request.body = JSON.stringify({
                    messages: [{ role: "assistant", content: text }, ...f.items.slice(1)],
                });
            }
        }
        assert.ok(f.run() === f.request, mode);
    }
});
test("reject tools, mixed media, signatures, protected ranges, plugin and recent text", () => {
    const f = fixture();
    const text = f.messages[0].text;
    for (const item of [
        { role: "assistant", content: text, tool_calls: [] },
        { role: "tool", content: text },
        { role: "assistant", content: [{ type: "text", text, signature: "signed" }] },
        { role: "assistant", content: [{ type: "text", text }, { type: "image" }] },
        { role: "assistant", content: [{ type: "tool_result", text }] },
    ]) {
        f.request.body = JSON.stringify({ messages: [item, ...f.items.slice(1)] });
        assert.ok(f.run() === f.request);
    }
    f.request.body = f.body;
    f.request.pluginMode = true;
    assert.ok(f.run() === f.request);
    f.request.pluginMode = false;
    f.request.nudge!.compressibleRanges[0].dangerous = true;
    assert.ok(f.run() === f.request);
    f.request.nudge!.compressibleRanges[0].dangerous = false;
    f.request.processedMessages = [f.messages[0]];
    assert.ok(f.run() === f.request);
});
test("no candidate on unknown measurement, changed deployment, stale reserve, cancellation or insufficient shrink", () => {
    for (const mode of [
        "unknown",
        "failure",
        "fits",
        "deployment",
        "output",
        "window",
        "cancel",
        "insufficient",
        "same",
    ]) {
        const f = fixture();
        let calls = 0;
        const out = f.run((url, body) => {
            if (mode === "unknown") return null;
            if (mode === "failure") throw Error();
            if (mode === "fits") return { limits, input: 4000 };
            if (++calls === 1) return meter(url, body);
            if (mode === "cancel") f.abort.abort();
            if (mode === "deployment") return { ...meter(url, body), deployment: Symbol() };
            if (mode === "window") return { input: 4000, limits: { ...limits, window: 33000 } };
            if (mode === "output") return { input: 4000, limits: { ...limits, output: 400 } };
            if (mode === "insufficient" || mode === "same") return { limits, input: mode === "same" ? 18000 : 16000 };
            return meter(url, body);
        });
        assert.ok(out === f.request, mode);
    }
});
