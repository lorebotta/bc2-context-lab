import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import test from "node:test";
import { setLogCapture } from "../src/logger.ts";
import { createAnthropicAdapter, createGoogleAdapter, createOpenaiAdapter, createResponsesAdapter } from "../src/loop/index.ts";
import { createCommandcodeAdapter } from "../src/loop/adapter-commandcode.ts";
import { pipePluginChatWithStrip, pipePluginJsonlWithStrip, pipePluginResponsesWithStrip } from "../src/plugin.ts";

const marker = "PRIVATE_REFERENCE_72";
const prefix = "visible answer ";
const text = prefix + '\x3cacp tokens="12" type="text" time="' + marker + '"';
const frame = (value: unknown) => "data: " + JSON.stringify(value) + "\n\n";
const event = (type: string, value: object) => "event: " + type + "\n" + frame({ type, ...value });
const done = "data: [DONE]\n\n";
const chat = (content: string) => frame({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: null }] }) + done;
const responses = event("response.output_text.delta", { output_index: 0, item_id: "i", content_index: 0, delta: text })
    + event("response.completed", { response: { status: "completed", output: [] } });
const jsonl = JSON.stringify({ type: "text-delta", text }) + "\n" + JSON.stringify({ type: "finish", finishReason: "stop" }) + "\n";
const messages = event("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
    + event("content_block_delta", { index: 0, delta: { type: "text_delta", text } })
    + event("content_block_stop", { index: 0 }) + event("message_stop", {});
const google = frame({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }] });

async function capture(run: (log: (line: string) => void) => Promise<string>, diagnostic: string, expected: string) {
    const lines: string[] = [];
    const log = (line: string) => { lines.push(line); };
    setLogCapture((_level, line) => log(line));
    try {
        const output = await run(log);
        assert.ok(output.includes(expected), "client output survives");
        if (expected === prefix) assert.ok(!output.includes(marker));
        assert.ok(lines.some(line => line.includes(diagnostic)), "diagnostic survives");
        assert.ok(lines.every(line => !line.includes(marker)), "text leaked into diagnostics");
    } finally {
        setLogCapture(null);
    }
}

for (const [wire, adapter, raw] of [
    ["chat", createOpenaiAdapter({}), chat(text)],
    ["messages", createAnthropicAdapter({}), messages],
    ["google", createGoogleAdapter({}), google],
    ["responses", createResponsesAdapter(), responses],
    ["commandcode", createCommandcodeAdapter({}), jsonl],
] as const) {
    test(wire + " adapter omits arbitrary tag attributes at drain", () => capture(async () => {
        let output = "";
        for await (const ev of adapter.parseStream(new Response(raw).body!, 1)) {
            if (ev.kind === "text") output += ev.delta;
        }
        return output;
    }, "held head dropped", prefix));
}

function pipe(wire: string, raw: string) {
    return async (log: (line: string) => void) => {
        const output: string[] = [];
        const res = {
            write(value: string | Buffer) { output.push(String(value)); return true; },
            end(value?: string | Buffer) { if (value) output.push(String(value)); },
            destroyed: false, writableEnded: false, once() {}, on() {},
        } as unknown as ServerResponse;
        const stream = new Response(raw).body!;
        if (wire === "responses") await pipePluginResponsesWithStrip(stream, res, undefined, log);
        else if (wire === "commandcode") await pipePluginJsonlWithStrip(stream, res, undefined, log);
        else await pipePluginChatWithStrip(stream, res, "openai", undefined, log);
        return output.join("");
    };
}

for (const [wire, raw] of [["chat", chat(text)], ["responses", responses], ["commandcode", jsonl]] as const) {
    test(wire + " plugin keeps drain diagnostics private", () => capture(pipe(wire, raw), "held head dropped", prefix));
}

const residue = marker + " m1234 </p> trailing prose";
test("raw forward remains byte-exact and logs no raw text", () => {
    const raw = frame({ other: residue });
    return capture(pipe("chat", raw + done), "raw forward carried", raw);
});

test("residue in prose is diagnosed without copying prose", () =>
    capture(pipe("chat", chat(residue)), "echo-residue-shaped", residue));

test("a timestamp in arbitrary prose or an extra tag attribute is not a trusted drain label", async () => {
    const { echoDiagnostic } = await import("../src/loop/tag-echo-filter.ts");
    const time = "2026-11-13 17:51:02";
    const tag = '\x3cacp tokens="12" type="text" time="' + time + '"';
    assert.equal(echoDiagnostic(tag, true), "len=" + tag.length + " time=" + time);
    assert.equal(echoDiagnostic(tag), "len=" + tag.length);
    for (const raw of [tag + " " + marker, "prose " + tag, tag.replace("17:51", "87:91"), marker, "😃"]) {
        assert.equal(echoDiagnostic(raw, true), "len=" + raw.length);
    }
});
