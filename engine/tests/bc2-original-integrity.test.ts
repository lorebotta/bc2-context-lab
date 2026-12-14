import assert from "node:assert/strict";
import test from "node:test";
import { buildStoredPlaceholder, createContentStore, createCore, defaultConfig, storeOriginal, type CoreMessage } from "acp-kernel";
import { applyCompressSettings } from "../src/compress-settings.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { resolveDecompress } from "../src/decompress-shared.ts";
import { getSession } from "../src/session.ts";
import { contentStoreOf, executeRetrieve, storeEffectiveCcr, takeRetrievalExport } from "../src/store.ts";
import { applyRanges } from "../src/stream.ts";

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

function folded(id: string) {
    const core = createCore();
    const ccr = { enabled: true, minToolTokens: 50 };
    const session = getSession("original-range-" + id);
    const config = applyCompressSettings(defaultConfig(200000), 200000, { ccr, absorb: { enabled: true, minToolTokens: 50 } });
    storeEffectiveCcr(session, ccr);
    const raw: CoreMessage[] = Array.from({ length: 20 }, (_, i) => ({
        id: "original_" + i, role: i % 2 ? "assistant" : "user", contentType: "text",
        text: '\x3cacp tokens="2K" type="text">m' + String(i + 1).padStart(5, "0") + "\x3c/acp>\nhistory detail " + i + " " + "x".repeat(2000),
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
