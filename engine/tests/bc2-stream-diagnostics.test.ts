import test from "node:test";
import assert from "node:assert/strict";
import { createCore, defaultConfig } from "acp-kernel";
import { buildCompressSystemPrompt } from "../src/compress-tool.ts";
import { setLogCapture } from "../src/logger.ts";
import { createGoogleAdapter, createOpenaiAdapter, runCompressLoop } from "../src/loop/index.ts";
import { getSession } from "../src/session.ts";
import { withFetchTransport } from "../src/fetch-transport.ts";

const privateText = "SYNTHETIC_CLIENT_CONTEXT_4711";
const frame = (value: unknown) => "data: " + JSON.stringify(value) + "\n\n";
const chunk = (delta: unknown, finish_reason: string | null = null) =>
    frame({ id: "c1", object: "chat.completion.chunk", created: 1, model: "synthetic", choices: [{ index: 0, delta, finish_reason }] });
const start = chunk({ role: "assistant" });
const done = "data: [DONE]\n\n";
const call = (args: string) => chunk({
    tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "compress", arguments: args } }],
}, "tool_calls");
let sequence = 0;

async function observe(sse: string, upstream: () => Response, protocol: "google" | "openai" = "openai") {
    const lines: string[] = [];
    const output: Buffer[] = [];
    let requests = 0;
    const ctx = {
        core: createCore(), config: defaultConfig(200000), session: getSession("stream-log-" + (++sequence)),
        messages: [], protocol, log: (message: string) => lines.push(message),
    };
    setLogCapture((_level, line) => lines.push(line));
    try {
        await withFetchTransport(async () => { requests++; return upstream(); }, async () => {
            const stream = new Response(sse).body!;
            for await (const part of runCompressLoop(stream, ctx, { model: "synthetic", stream: true },
                { url: "http://127.0.0.1:9/v1/chat/completions", headers: {} },
                protocol === "google" ? createGoogleAdapter({}) : createOpenaiAdapter({ model: "synthetic" }),
                buildCompressSystemPrompt())) output.push(part);
        });
    } finally {
        setLogCapture(null);
    }
    return { lines, requests, text: Buffer.concat(output).toString("utf8") };
}

test("unparseable arguments expose structural hints only, with the original recovery path", async () => {
    const args = '{"content":[{"summary":"' + privateText;
    const { lines, text, requests } = await observe(start + call(args) + done,
        () => new Response(start + chunk({ content: "recovered" }, "stop") + done));
    assert.equal(requests, 1);
    assert.ok(text.includes("recovered"));
    assert.ok(lines.some(line => line.includes("arguments not parseable JSON") && line.includes("len=" + args.length)));
    assert.ok(lines.every(line => !line.includes(privateText)));
});

test("replay HTTP error remains in the response to the client and out of both log channels", async () => {
    const { lines, text, requests } = await observe(start + call('{"content":[]}') + done,
        () => Response.json({ error: { message: privateText } }, { status: 400 }));
    assert.equal(requests, 1);
    assert.ok(text.includes(privateText));
    assert.ok(lines.some(line => line.includes("upstream error 400")));
    assert.ok(lines.every(line => !line.includes(privateText)));
});

test("in-band failure keeps the error channel without logging the model's message", async () => {
    const sse = start + chunk({ content: "already visible" }) + frame({ error: { message: privateText, type: "server_error" } });
    const { lines, text } = await observe(sse, () => new Response(sse));
    assert.ok(text.includes(privateText));
    assert.ok(lines.some(line => line.includes("upstream stream error")));
    assert.ok(lines.every(line => !line.includes(privateText)));
});

test("Google logs keep only known status labels and HTTP codes", async () => {
    for (const [status, code] of [["UNAVAILABLE", 503], [privateText, 503], ["INTERNAL", privateText]] as const) {
        const sse = frame({ error: { status, code, message: privateText } });
        const { lines, text } = await observe(sse, () => new Response(sse), "google");
        assert.ok(text.includes(privateText));
        assert.ok(lines.every(line => !line.includes(privateText)));
        assert.equal(lines.some(line => line.includes("UNAVAILABLE (503)")), status === "UNAVAILABLE");
    }
});

test("a failed truncation retry records the status without the rejected body", async () => {
    const { lines, requests } = await observe(start, () => Response.json({ error: privateText }, { status: 400 }));
    assert.equal(requests, 1);
    assert.ok(lines.some(line => line.includes("truncation retry failed") && line.includes("400")));
    assert.ok(lines.every(line => !line.includes(privateText)));
});

test("a transport exception can carry arbitrary text", async () => {
    const { lines, requests } = await observe(start, () => { throw new Error(privateText); });
    assert.ok(requests > 0);
    assert.ok(lines.some(line => line.includes("truncation retry failed")));
    assert.ok(lines.every(line => !line.includes(privateText)));
});
