import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import test from "node:test";
import { setLogCapture } from "../src/logger.ts";
import { pipePluginChatWithStrip, pipePluginJsonlWithStrip, pipePluginResponsesWithStrip } from "../src/plugin.ts";

const marker = "PRIVATE_BUFFER_CONTENT_316";
const frame = (value: unknown) => "data: " + JSON.stringify(value) + "\n\n";
type Wire = "openai" | "anthropic" | "google" | "responses" | "commandcode";
const partial = 'data: {"text":"' + marker;
const meta = { status: 200, contentType: "text/event-stream; boundary=" + marker, requestId: marker, opencodeLogId: marker, cfRay: marker };

async function cut(wire: Wire, data: string, fault?: unknown, headers?: typeof meta, retry = false) {
    const lines: string[] = [];
    const output: string[] = [];
    const log = (line: string) => { lines.push(line); };
    const res = {
        write(value: string | Buffer) { output.push(String(value)); return true; },
        end(value?: string | Buffer) { if (value) output.push(String(value)); },
        destroyed: false, writableEnded: false, once() {}, on() {},
    } as unknown as ServerResponse;
    let sent = false;
    const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
            if (!sent && data) { sent = true; ctrl.enqueue(new TextEncoder().encode(data)); }
            else if (fault !== undefined) ctrl.error(fault);
            else ctrl.close();
        },
    });
    let count = 0;
    const refetch = retry ? async () => { count++; throw new Error(marker); } : undefined;
    setLogCapture((_level, line) => log(line));
    try {
        if (wire === "responses") await pipePluginResponsesWithStrip(stream, res, undefined, log, refetch, undefined, false, undefined, headers);
        else if (wire === "commandcode") await pipePluginJsonlWithStrip(stream, res, undefined, log);
        else await pipePluginChatWithStrip(stream, res, wire, undefined, log, refetch, undefined, false, undefined, headers);
    } finally {
        setLogCapture(null);
    }
    assert.ok(lines.some(line => line.includes("upstream stream truncated")));
    assert.ok(output.length > 0);
    assert.ok(lines.every(line => !line.includes(marker)), "text leaked into logs");
    const raw = lines.map(line => /; diag=(\{.*\})\]$/.exec(line)?.[1]).find(Boolean);
    return { count, lines, output: output.join(""), diag: (raw ? JSON.parse(raw) : {}) as Record<string, unknown> };
}

for (const wire of ["openai", "responses", "anthropic", "google", "commandcode"] as const) {
    test(wire + " cut omits arbitrary exception text and cause labels", async () => {
        const cause = Object.assign(new Error(marker), { name: marker, code: marker });
        const failure = Object.assign(new Error(marker, { cause }), { name: marker, code: marker });
        const { output, diag } = await cut(wire, "", failure);
        assert.ok(!output.includes(marker));
        if (wire !== "commandcode") assert.equal(diag.cause, "read-error");
    });
}

for (const wire of ["openai", "responses"] as const) {
    test(wire + " truncated JSON records the remaining byte count only", async () => {
        const { diag, output } = await cut(wire, partial + "😃");
        assert.ok(!output.includes(marker));
        assert.equal(diag.eofBufferBytes, Buffer.byteLength(partial + "😃"));
        assert.equal(diag.eofBufferHead, undefined);
    });

    test(wire + " cut omits free-form trace fields and media parameters", async () => {
        const { diag } = await cut(wire, "", undefined, meta);
        assert.equal(diag.upstreamContentType, "text/event-stream");
        assert.equal(diag.upstreamRequestId, undefined);
    });

    test(wire + " failed zero-byte retry does not log the exception", async () => {
        const { count } = await cut(wire, "", undefined, undefined, true);
        assert.equal(count, 1);
    });
}

for (const wire of ["anthropic", "responses"] as const) {
    test(wire + " unrecognized event type is never copied into truncation logs", async () => {
        const { diag } = await cut(wire, frame({ type: marker }));
        assert.deepEqual(diag.lastEventTypes, ["other"]);
    });
}

test("a non-Error read failure need not be stringifiable", async () => {
    const { diag } = await cut("openai", "", Object.create(null));
    assert.equal(diag.cause, "read-error");
});

test("a throwing cause accessor does not block the in-band error", async () => {
    const fault = Object.defineProperty(new Error("synthetic"), "cause", { get() { throw new Error(marker); } });
    const { diag, output } = await cut("responses", "", fault);
    assert.equal(diag.cause, "read-error");
    assert.ok(output.includes("upstream_stream_truncated"));
});

test("valid event and error categories survive without custom content", async () => {
    const fault = Object.assign(new Error(marker), { code: "ECONNRESET" });
    const { diag } = await cut("responses", frame({ type: "response.created", response: { id: "r1" } }), fault);
    assert.deepEqual(diag.lastEventTypes, ["response.created"]);
    assert.equal(diag.readError, "Error/ECONNRESET: upstream socket reset mid-stream");
});

test("a non-standard finish label is delivered but kept out of the report", async () => {
    const data = frame({ choices: [{ index: 0, delta: { content: "answer" }, finish_reason: marker }] });
    const { diag, output } = await cut("openai", data);
    assert.ok(output.includes(marker));
    assert.deepEqual(diag.lastEventTypes, ["chunk:finish=other"]);
    assert.equal(diag.finishReason, "other");
});

test("old callers cannot serialize a diagnostic body preview", async () => {
    const { emitUpstreamTruncation } = await import("../src/stream-error.ts");
    const logs: string[] = [];
    const res = { write() { return true; } } as unknown as ServerResponse;
    emitUpstreamTruncation(res, "openai", false, line => logs.push(line), {
        protocol: "openai", cause: "eof", classification: "no-terminal-seen", events: 0,
        unparseableForwarded: 0, bytes: 42, lastEventTypes: [], eofBufferBytes: 42, eofBufferHead: marker,
        visibleChars: 0, sawStrippedEcho: false, retryZeroByteCutSpent: false, retryDegenerateSpent: false,
    });
    assert.ok(logs.some(line => line.includes('"eofBufferBytes":42')));
    assert.ok(logs.every(line => !line.includes(marker)));
});
