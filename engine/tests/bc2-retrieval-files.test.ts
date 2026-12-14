import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, linkSync, lstatSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createContentStore, storeOriginal } from "acp-kernel";
import { getSession } from "../src/session.ts";
import { executeRetrieve, takeRetrievalExport } from "../src/store.ts";
import { setLogCapture } from "../src/logger.ts";
import { stateDir } from "../src/paths.ts";
import { rmrf } from "./tmp-rm.ts";

const ref = "m00011";
const sample = "exact bytes: 🔐\r\nÜ\n".repeat(2200);

function local(name: string, fn: () => void) {
    test(name, async () => {
        const previous = process.env.XDG_STATE_HOME;
        const root = mkdtempSync(join(tmpdir(), "bc2-retrieve-"));
        process.env.XDG_STATE_HOME = root;
        try {
            fn();
        } finally {
            setLogCapture(null);
            if (previous === undefined) delete process.env.XDG_STATE_HOME;
            else process.env.XDG_STATE_HOME = previous;
            await rmrf(root);
        }
    });
}

function seeded(id: string, text = sample, tokens = 60000) {
    const session = getSession("private_session_" + id);
    session.contentStore = storeOriginal(createContentStore(), { ref, rawId: "raw_1", text, kind: "text", tokens, head: "preview" });
    return session;
}

function exportFile(session: ReturnType<typeof seeded>) {
    const receipt = executeRetrieve({ ref }, session);
    assert.equal(receipt.outcome, "success");
    const file = /<acp-retrieved-file [^>]*path="([^"]+)"/.exec(receipt.text)?.[1]?.replaceAll("&amp;", "&");
    assert.ok(file);
    assert.ok(!file.includes(session.id));
    assert.ok(!relative(join(stateDir(), "retrieve"), file).startsWith(".."));
    assert.ok(!JSON.stringify(receipt).includes("exact bytes"));
    return file;
}

local("retrieval paths isolate sessions, generations and identical retries", () => {
    const a = seeded("a");
    const first = exportFile(a);
    const second = exportFile(seeded("b"));
    assert.notEqual(first, second, "even equal originals belong to their own session");
    assert.equal(exportFile(a), first);
    const third = exportFile(seeded("a", "new generation"));
    assert.notEqual(third, first);
    assert.deepEqual(readFileSync(first), Buffer.from(sample));
    assert.equal(readFileSync(third, "utf8"), "new generation");
    if (process.platform !== "win32") {
        assert.equal(lstatSync(first).mode & 0o077, 0);
        assert.equal(lstatSync(dirname(first)).mode & 0o077, 0);
    }
});

local("an altered file is neither overwritten nor claimed as delivered", () => {
    const session = seeded("altered");
    const path = exportFile(session);
    const changed = sample.replace("exact", "other");
    assert.equal(Buffer.byteLength(changed), Buffer.byteLength(sample));
    writeFileSync(path, changed);
    const before = session.stats.retrieveDelivered;
    const failure = executeRetrieve({ ref }, session);
    assert.equal(failure.outcome, "failure");
    assert.ok(!failure.text.includes(path));
    assert.equal(readFileSync(path, "utf8"), changed);
    assert.equal(takeRetrievalExport(failure), undefined);
    assert.equal(session.stats.retrieveDelivered, before);
});

local("the native export is bound to the exact receipt and released on consumption", () => {
    const session = seeded("native");
    const receipt = executeRetrieve({ ref }, session);
    assert.equal(takeRetrievalExport({ ...receipt }), undefined);
    seeded("native", "new generation");
    const snapshot = takeRetrievalExport(receipt);
    assert.ok(snapshot);
    assert.equal(snapshot.text, sample);
    assert.equal(readFileSync(snapshot.path, "utf8"), sample);
    assert.equal(takeRetrievalExport(receipt), undefined);
});

local("a mismatched stored hash cannot create an export or a delivery", () => {
    const session = seeded("hash");
    const store = session.contentStore!;
    store.byHash[store.byRef[ref].hash] = "changed";
    const result = executeRetrieve({ ref }, session);
    assert.equal(result.outcome, "failure");
    assert.equal(takeRetrievalExport(result), undefined);
    assert.equal(session.stats.retrieveDelivered ?? 0, 0);
});

local("private exports never reuse files with other hard links", () => {
    const session = seeded("linked");
    const path = exportFile(session);
    linkSync(path, join(stateDir(), "also.txt"));
    assert.equal(executeRetrieve({ ref }, session).outcome, "failure");
});

local("a linked retrieval directory is refused without exporting private data", () => {
    const session = seeded("redirect");
    const root = stateDir();
    const outside = mkdtempSync(join(process.env.XDG_STATE_HOME!, "elsewhere-"));
    mkdirSync(root, { recursive: true });
    symlinkSync(outside, join(root, "retrieve"), process.platform === "win32" ? "junction" : "dir");
    assert.equal(executeRetrieve({ ref }, session).outcome, "failure");
    assert.deepEqual(readdirSync(outside), []);
});

if (process.platform !== "win32") local("a public file or snapshot directory is refused", () => {
    const session = seeded("permissions");
    const path = exportFile(session);
    chmodSync(path, 0o644);
    assert.equal(executeRetrieve({ ref }, session).outcome, "failure");
    chmodSync(path, 0o600);
    chmodSync(dirname(path), 0o755);
    assert.equal(executeRetrieve({ ref }, session).outcome, "failure");
});

local("export diagnostics omit file paths and arbitrary missing identifiers", () => {
    const lines: string[] = [];
    setLogCapture((_level, line) => lines.push(line));
    const s = seeded("logs");
    exportFile(s);
    assert.equal(executeRetrieve({ ref: "PRIVATE_MISSING_VALUE" }, s).outcome, "failure");
    assert.ok(lines.length > 0);
    assert.ok(!lines.join("\n").includes(stateDir()));
    assert.ok(!lines.join("\n").includes("PRIVATE_MISSING_VALUE"));
});

local("short originals stay inline, unchanged and without a pointer", () => {
    const result = executeRetrieve({ ref }, seeded("inline", "short\r\ntext", 7));
    assert.equal(result.outcome, "success");
    assert.ok(result.text.includes("short\r\ntext"));
    assert.ok(!result.text.includes("acp-retrieved-file"));
});
