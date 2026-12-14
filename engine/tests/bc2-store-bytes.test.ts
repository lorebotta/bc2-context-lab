import test from "node:test";
import assert from "node:assert/strict";
import { buildStoredPlaceholder, createContentStore, createCore, defaultConfig, storeOriginal } from "acp-kernel";
import { getSession } from "../src/session.ts";
import { adoptContentStore, storeEffectiveCcr } from "../src/store.ts";
import { handleAcpStatus } from "../src/acp-status.ts";

const text = "naïve\n大きい\r\n📦 ".repeat(512);
const first = { ref: "m00001", rawId: "a", kind: "text", head: "naïve", text, tokens: 2000 };
const second = { ...first, ref: "m00002", rawId: "b", command: "résumé 🗂" };
const third = { ...first, ref: "m00003", rawId: "c", text: "東京".repeat(180) };

function savings(entry: typeof first) {
    const placeholder = buildStoredPlaceholder({ ...entry, retrieveToolName: "read_original" });
    return Math.max(0, Buffer.byteLength(entry.text) - Buffer.byteLength(placeholder));
}
function setup(name: string) {
    const session = getSession("store-byte-" + name);
    storeEffectiveCcr(session, { enabled: true, toolName: "read_original" });
    return session;
}

test("unique UTF-8 bytes and estimated placeholder savings use separate denominators", () => {
    const session = setup("utf8");
    const a = storeOriginal(createContentStore(), first);
    adoptContentStore(session, a);
    assert.equal(session.stats.storedBytes, Buffer.byteLength(text));
    assert.equal(session.stats.storeBytesSaved, savings(first));
    const b = storeOriginal(a, second);
    adoptContentStore(session, b);
    assert.equal(session.stats.storedBytes, Buffer.byteLength(text));
    assert.equal(session.stats.storeBytesSaved, savings(first) + savings(second));
    const c = storeOriginal(b, third);
    adoptContentStore(session, c);
    adoptContentStore(session, structuredClone(c));
    assert.equal(session.stats.storedBytes, Buffer.byteLength(text + third.text));
    assert.equal(session.stats.storeBytesSaved, savings(first) + savings(second) + savings(third));
});

test("command-based placeholder uses the command, and shorter content saves zero", () => {
    const session = setup("command");
    const command = { ...second, text: "A".repeat(2048), head: "X" };
    const a = storeOriginal(createContentStore(), command);
    adoptContentStore(session, a);
    assert.equal(session.stats.storeBytesSaved, savings(command));
    adoptContentStore(session, storeOriginal(a, { ...third, text: "a" }));
    assert.equal(session.stats.storeBytesSaved, savings(command));
});

test("a loaded store counts older payloads on growth without crediting them twice", () => {
    const session = setup("reload");
    const a = storeOriginal(createContentStore(), first);
    session.contentStore = a;
    session.stats.storedBytes = text.length;
    session.stats.storeBytesSaved = 1234;
    adoptContentStore(session, storeOriginal(a, third));
    assert.equal(session.stats.storedBytes, Buffer.byteLength(text + third.text));
    assert.equal(session.stats.storeBytesSaved, 1234 + savings(third));
});

test("the reported byte difference is labeled as an estimate", () => {
    const session = setup("status");
    adoptContentStore(session, storeOriginal(createContentStore(), first));
    const status = handleAcpStatus({}, { session, core: createCore(), config: defaultConfig(200000), messages: [] });
    assert.match(status.text, /STORE \(CCR\).*estimated/i);
    assert.doesNotMatch(status.text, /saved on wire/);
});

test("the byte totals match a fresh UTF-8 count for every immutable store in a sequence", () => {
    const session = setup("generated");
    const alphabet = ["π", "📚", "e\u0301", "\r\n", "⌛", "a", "文", "\u0000", "é"];
    let store = createContentStore();
    let expected = 0;
    for (let i = 0; i < 128; i++) {
        const entry = {
            ...first, ref: "m" + String(i + 1).padStart(5, "0"), rawId: String(i),
            text: alphabet[i % alphabet.length].repeat(1 + i % 27 * 18),
        };
        store = storeOriginal(store, entry);
        expected += savings(entry);
        adoptContentStore(session, store);
        const bytes = Object.values(store.byHash).reduce((sum, value) => sum + new TextEncoder().encode(value).length, 0);
        assert.equal(session.stats.storedBytes, bytes);
        assert.equal(session.stats.storeBytesSaved, expected);
    }
    // Replacing a generation without the earlier hashes invalidates the incremental base.
    const entry = { ...third, ref: "m99001" };
    adoptContentStore(session, storeOriginal(createContentStore(), entry));
    assert.equal(session.stats.storedBytes, Buffer.byteLength(entry.text));
});

test("a previous table whose payloads can no longer be loaded does not block adoption", () => {
    const session = setup("evicted");
    const original = storeOriginal(createContentStore(), first);
    session.contentStore = new Proxy(original, {
        get(store, key) {
            if (key === "byHash") throw new Error("evicted");
            return Reflect.get(store, key);
        },
    });
    const incoming = storeOriginal(original, second);
    adoptContentStore(session, incoming);
    assert.equal(session.stats.storedBytes, Buffer.byteLength(text));
    assert.equal(session.stats.storeBytesSaved, savings(second));
});
