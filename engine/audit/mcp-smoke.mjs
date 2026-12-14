// Exercise the compiled public API with a real, dedicated child process.
// Single in-memory fixture, no configuration discovery, files or upstream.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
const text = "Agenda 🦀 SQLite WAL\nKeep this line as data.";
if (process.argv[2] === "--fixture") {
    const { openContextIndex } = await import("../dist/index.js");
    const allowed = new Set(["open", "ingest", "index", "load", "search", "status", "mcp", "pack"]);
    const db = openContextIndex({
        authorize: (action) =>
            allowed.has(action)
                ? { principalId: "fixture", scopeId: "demo", sessionId: "ephemeral", version: 1 }
                : null,
        async readSource(s, originRef) {
            if (originRef !== "m1") return null;
            return { ...s, originRef, seq: 1, occurredAt: 1, visibility: "indexable", bytes: Buffer.from(text) };
        },
        localTokenizer: {
            revision: "synthetic-byte-price",
            count: (s) => ({ revision: "synthetic-byte-price", upper: Buffer.byteLength(s) }),
        },
    });
    try {
        assert.ok((await db.ingest({ originRef: "m1" })).ok);
        await db.connectMcp().serve(process.stdin, process.stdout);
    } finally {
        db.close();
    }
} else {
    const child = spawn(
        process.execPath,
        ["--import", "./audit/preload-local.mjs", fileURLToPath(import.meta.url), "--fixture"],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, timeout: 10000 },
    );
    child.stderr.resume();
    const closed = new Promise((resolve) => child.once("close", resolve));
    const messages = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    const send = (method, params, id) =>
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
    async function rpc(method, params) {
        send(method, params, ++id);
        const line = await messages.next();
        assert.equal(line.done, false);
        const response = JSON.parse(line.value);
        assert.equal(response.id, id);
        assert.equal(response.jsonrpc, "2.0");
        assert.equal(response.error, undefined);
        return response.result;
    }
    async function tool(name, args) {
        const reply = await rpc("tools/call", { name, arguments: args });
        const result = JSON.parse(reply.content[0].text);
        assert.equal(result.ok, true);
        return result.value;
    }
    try {
        const init = await rpc("initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "bc2-test", version: "1" },
        });
        assert.equal(init.protocolVersion, "2025-06-18");
        send("notifications/initialized", {});
        const tools = (await rpc("tools/list", {})).tools.map((x) => x.name).sort();
        assert.deepEqual(tools, ["bc2_load", "bc2_pack", "bc2_search", "bc2_status"]);
        const [{ ref, revision, sha256 }] = await tool("bc2_search", { query: "SQLite" });
        let cursor,
            pages = 0,
            original = "";
        do {
            const page = await tool("bc2_load", { ref, revision, cursor, maxBytes: 11 });
            assert.equal(page.authority, "data");
            original += page.text;
            cursor = page.nextByte;
            assert.ok(++pages <= 10);
        } while (cursor !== null);
        assert.equal(original, text);
        assert.equal(createHash("sha256").update(original).digest("hex"), sha256);
        const pack = await tool("bc2_pack", { query: "SQLite", maxTokens: 512 });
        assert.equal(JSON.parse(pack.json).evidence[0].text, text);
        const status = await tool("bc2_status", {});
        assert.equal(status.loads, pages);
        child.stdin.end();
        assert.equal((await messages.next()).done, true);
        assert.equal(await closed, 0);
        console.log(
            JSON.stringify({
                protocol: init.protocolVersion,
                tools,
                requests: id,
                pages,
                sha256,
                packBytes: pack.bytes,
            }),
        );
    } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill();
    }
}
