import test from "node:test";
import assert from "node:assert/strict";
import { createCore, type Config } from "acp-kernel";
import { compressLoopResponsesJson } from "../src/compress-loop-responses.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { setLogCapture } from "../src/logger.ts";
import { withFetchTransport } from "../src/fetch-transport.ts";
import { UpstreamHttpError } from "../src/fetch-util.ts";
import { getSession } from "../src/session.ts";
import { rewriteResponsesJsonResponseAsync } from "../src/stream-responses.ts";
import { rewriteGoogleJsonResponseAsync } from "../src/stream-google.ts";
import { rewriteOpenaiJsonResponseAsync } from "../src/stream-openai.ts";
import { rewriteJsonResponseAsync } from "../src/stream.ts";
import { compressLoopAnthropicJson } from "../src/compress-loop-anthropic.ts";

const privateText = "SYNTHETIC_PRIVATE_DETAIL";
let seq = 0;
const call = (name: string, args: string) => ({
    type: "function_call", id: "fc_" + name, call_id: "call_" + name, name, arguments: args,
});
const host = call("host", "{}");
function fixture() {
    const lines: string[] = [];
    const ctx = {
        core: createCore(), config: { modelContextLimit: 200000 } as Config, messages: [],
        session: getSession("json-logs-" + (++seq)), textProtocol: true,
        log: (msg: string) => lines.push(msg),
    };
    async function run(output: unknown[], status = 200) {
        const payload = status === 200 ? { output: [] } : { error: { message: privateText } };
        return withFetchTransport(async () => Response.json(payload, { status }), () =>
            compressLoopResponsesJson({ output }, ctx, { model: "fixture", input: [] },
                { url: "http://127.0.0.1:9/v1/responses", headers: {} }));
    }
    return { lines, ctx, run };
}

function check(name: string, body: (f: ReturnType<typeof fixture>) => Promise<void>) {
    test(name, async () => {
        const f = fixture();
        setLogCapture((_level, line) => f.lines.push(line));
        try {
            await body(f);
            assert.ok(f.lines.length, "operational diagnostics still present");
            assert.equal(f.lines.filter(line => line.includes(privateText)).length, 0,
                "private content in diagnostics");
        } finally {
            setLogCapture(null);
        }
    });
}

for (const mixed of [true, false]) {
    check("malformed arguments never logged, mixed=" + mixed, async ({ lines, run }) => {
        await run([call("compress", '{"content":"' + privateText), ...(mixed ? [host] : [])]);
        assert.ok(lines.some(line => line.includes("JSON.parse failed") && line.includes("len=")));
    });
    check("tool response content excluded from diagnostics, mixed=" + mixed, async ({ lines, run }) => {
        const reply = await run([call("decompress", JSON.stringify({ imageRef: privateText })), ...(mixed ? [host] : [])]);
        assert.ok(lines.some(line => line.includes("responses JSON decompress")));
        if (mixed) assert.ok(JSON.stringify(reply).includes(privateText), "client receipt is preserved");
    });
}

check("provider rejection is intact on the typed error only", async ({ run, lines }) => {
    await assert.rejects(run([call("compress", '{"content":[]}')], 400),
        (error: unknown) => error instanceof UpstreamHttpError && error.status === 400 && error.body.includes(privateText));
    assert.ok(lines.some(line => line.includes("upstream error 400")));
});

check("unknown argument names are not diagnostics", async ({ lines }) => {
    const parsed = parseCompressInput({ [privateText]: 42 });
    assert.ok(!parsed.diagnostics.ok);
    assert.ok(lines.some(line => line.includes("rejected: kind=")));
});

const text = privateText + ' <acp tokens="177" type="text">m00001</acp>';
for (const [wire, rewrite, body] of [
    ["Responses", rewriteResponsesJsonResponseAsync, { output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] }],
    ["Chat", rewriteOpenaiJsonResponseAsync, { choices: [{ message: { role: "assistant", content: text } }] }],
    ["Google", rewriteGoogleJsonResponseAsync, { candidates: [{ content: { role: "model", parts: [{ text }] } }] }],
    ["Messages", rewriteJsonResponseAsync, { content: [{ type: "text", text }] }],
] as const) {
    check(wire + " tag-echo diagnostics exclude the rest of the response", async ({ ctx, lines }) => {
        await rewrite(body, ctx);
        assert.ok(lines.some(line => line.includes("tag-echo")));
        assert.ok(JSON.stringify(body).includes(privateText));
        assert.ok(!JSON.stringify(body).includes("m00001"));
    });
}

check("Messages provider rejection is intact on the typed error only", async ({ ctx, lines }) => {
    const body = { content: [{ type: "tool_use", id: "tu_compress", name: "compress", input: { content: [] } }] };
    const opts = { url: "http://127.0.0.1:9/v1/messages", headers: {} };
    await withFetchTransport(async () => Response.json({ error: privateText }, { status: 400 }), () =>
        assert.rejects(compressLoopAnthropicJson(body, ctx, {}, { messages: [] }, opts),
            (error: unknown) => error instanceof UpstreamHttpError && error.status === 400 && error.body.includes(privateText)));
    assert.ok(lines.some(line => line.includes("upstream error 400")));
});
