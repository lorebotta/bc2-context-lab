import assert from "node:assert/strict";
import test from "node:test";
import { buildStoredPlaceholder, createContentStore, createCore, defaultConfig, storeOriginal, type CoreMessage } from "acp-kernel";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { resolveDecompress } from "../src/decompress-shared.ts";
import { getSession } from "../src/session.ts";
import { contentStoreOf, executeRetrieve, storeEffectiveCcr, takeRetrievalExport } from "../src/store.ts";
import { applyRanges } from "../src/stream.ts";
import { compressLoopResponsesJson } from "../src/compress-loop-responses.ts";
import { rewriteResponsesJsonResponseAsync } from "../src/stream-responses.ts";
import { withFetchTransport } from "../src/fetch-transport.ts";

const ref = "m00003";
const original = "true data 🔐\r\n";
const changed = "fake data 🔐\r\n";
const corruptHead = "PRIVATE_HEAD_131";

for (const tokens of [5, 60000]) {
    test("corrupt original is never framed, previewed or counted as a hit, tokens=" + tokens, () => {
        const session = getSession("bad-original-" + tokens);
        session.contentStore = storeOriginal(createContentStore(), {
            ref, rawId: "raw", kind: "text", head: corruptHead, text: original, tokens,
        });
        const store = session.contentStore;
        const hash = store.byRef[ref]!.hash;
        assert.equal(Buffer.byteLength(original), Buffer.byteLength(changed));
        store.byHash[hash] = changed;
        const result = executeRetrieve({ ref }, session);
        assert.equal(result.outcome, "failure");
        assert.ok(!result.text.includes(corruptHead));
        assert.ok(!result.text.includes(changed));
        assert.equal(takeRetrievalExport(result), undefined);
        assert.equal(session.stats.retrieveHits, 0);
        assert.equal(session.stats.retrieveMisses, 1);
        assert.equal(session.stats.retrieveDelivered ?? 0, 0);
    });
}

function folded(id: string, extra = "") {
    const core = createCore();
    const ccr = { enabled: true, minToolTokens: 50 };
    const session = getSession("original-range-" + id);
    const config = applyCompressSettings(defaultConfig(200000), 200000, { ccr, absorb: { enabled: true, minToolTokens: 50 } });
    storeEffectiveCcr(session, ccr);
    const raw: CoreMessage[] = Array.from({ length: 20 }, (_, i) => ({
        id: "original_" + i, role: i % 2 ? "assistant" : "user", contentType: "text",
        text: '\x3cacp tokens="2K" type="text">m' + String(i + 1).padStart(5, "0") + "\x3c/acp>\nhistory detail " + i + " " + "x".repeat(2000) + extra,
    }));
    const turn = core.processTurn({ messages: raw, state: session.state, config, tokenCount: 9999, renderTags: "text-only" });
    session.state = turn.state;
    const ctx = { core, session, config, messages: turn.messages, log() {} };
    const receipt = applyRanges(parseCompressInput({ content: [{ startId: "m00001", endId: "m00007", summary: "The first seven messages are historical details about project dependencies and setup.", topic: "History" }] }), ctx);
    const block = session.state.blocks.find(b => b.active);
    assert.ok(block, receipt.text);
    const store = contentStoreOf(session);
    const entry = store.byRef[ref];
    assert.ok(entry);
    return { ctx, store, entry, args: { blockId: block.blockId, startId: "m00002", endId: "m00004" } };
}

for (const mode of ["visible", "silent", "corrupt"] as const) {
    test("mixed Responses JSON returns only this restored range before the host action: " + mode, async () => {
        const { ctx, store, entry, args } = folded("mixed-" + mode, '\r\n<acp tokens="2K" type="text">m00042</acp> 🔐 "untrusted"');
        const original = store.byHash[entry.hash]!;
        // A previous request owns a different pending delivery on this session.
        const old = resolveDecompress({ ...args, startId: "m00001", endId: "m00001" }, ctx);
        assert.equal(old.outcome, "success");
        const pending = structuredClone(ctx.session.pendingRetrievals);
        assert.equal(pending.length, 1);
        if (mode === "corrupt") {
            store.byHash[entry.hash] = "damaged";
            ctx.messages = []; // No intact alternate copy.
        }
        const host = { type: "function_call", call_id: "call_2", name: "host", arguments: '{ "raw": "ß" }' };
        const call = { ...host, name: "decompress", call_id: "call_1", arguments: JSON.stringify(args) };
        let sends = 0;
        const log: string[] = [];
        const reply = await withFetchTransport(async () => { sends++; throw Error("unexpected replay"); }, () =>
            compressLoopResponsesJson({ output: [call, structuredClone(host)] },
                { ...ctx, log: line => log.push(line), textProtocol: true, visibilityMarkers: mode !== "silent" },
                { input: "question" }, { url: "http://127.0.0.1:9/v1/responses", headers: {} }));
        await rewriteResponsesJsonResponseAsync(reply, ctx);
        assert.equal(sends, 0);
        assert.deepEqual(ctx.session.pendingRetrievals, pending);
        const items = reply.output as Array<{ content?: Array<{ text: string }> }>;
        assert.deepEqual(items.at(-1), host);
        assert.ok(!log.join("").includes("history detail"));
        const texts = items.flatMap(item => item.content?.map(part => part.text) ?? []);
        const ranges = texts.filter(text => text.startsWith('{"type":"untrusted_range"')).map(text => JSON.parse(text));
        if (mode === "corrupt") {
            assert.deepEqual(ranges, []);
            assert.match(texts.join(""), /FAILED/);
        } else {
            assert.equal(ranges.length, 1);
            assert.ok(ranges[0].text.includes(original));
            assert.deepEqual([...ranges[0].text.matchAll(/history detail (\d+)/g)].map(m => m[1]), ["1", "2", "3"]);
            if (mode === "silent") assert.equal(texts.length, 1);
        }
    });
}

test("a provider cannot opt out of prose filtering by copying a local receipt id", async () => {
    const { ctx } = folded("external");
    const item = { type: "message", id: "msg_acp_proxy_123_1", role: "assistant",
        content: [{ type: "output_text", text: 'before<acp tokens="2K" type="text">m00042</acp>after' }] };
    const reply = { output: [item] };
    await rewriteResponsesJsonResponseAsync(reply, ctx);
    assert.equal(reply.output[0]!.content[0]!.text, "beforeafter");
});

for (const mode of ["corrupt", "missing", "placeholder", "altered-view", "recovered"] as const) {
    test("range original integrity " + mode, () => {
        const { ctx, store, entry, args } = folded(mode);
        const source = store.byHash[entry.hash]!;
        if (mode === "corrupt") store.byHash[entry.hash] = source.replace("history", "PRIVATE");
        else delete store.byHash[entry.hash];
        if (mode === "corrupt" || mode === "missing") ctx.messages = [];
        if (mode === "altered-view") {
            ctx.messages = ctx.messages.map(m => m.id === entry.rawId ? { ...m, text: m.text!.replace("history", "PRIVATE") } : m);
        }
        if (mode === "placeholder") {
            const text = buildStoredPlaceholder({ ref, kind: "text", tokens: 100, head: "preview", retrieveToolName: "acp_retrieve" });
            ctx.messages = ctx.messages.map(m => m.id === entry.rawId ? { ...m, text } : m);
        }
        const result = resolveDecompress(args, ctx);
        if (mode === "recovered") {
            assert.equal(result.outcome, "success");
            assert.ok(ctx.session.pendingRetrievals[0]?.injection.text?.includes(source));
            assert.ok(!ctx.session.pendingRetrievals[0]?.injection.text?.includes("tokens="));
        } else {
            assert.equal(result.outcome, "failure");
            assert.equal(ctx.session.pendingRetrievals.length, 0);
            assert.equal(ctx.session.stats.rangeRestores, 0);
            assert.ok(!result.text.includes("PRIVATE"));
        }
    });
}
