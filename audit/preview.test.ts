import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../prova-bc2.mjs", import.meta.url));

async function roundtrip() {
    const proc = spawn(process.execPath, [script, "--stdio"], { stdio: "pipe", windowsHide: true, timeout: 15000 });
    const closed = once(proc, "close");
    proc.stderr.resume();
    const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
    let id = 0;
    async function rpc(method: string, params = {}, notification = false) {
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id: notification ? undefined : ++id }) + "\n");
        if (notification) return;
        const line = await lines.next();
        assert.ok(!line.done);
        const answer = JSON.parse(line.value);
        assert.equal(answer.id, id);
        return answer;
    }
    async function tool(name: string, args = {}) {
        const answer = await rpc("tools/call", { name, arguments: args });
        return JSON.parse(answer.result.content[0].text);
    }
    try {
        const info = await rpc("initialize", {
            protocolVersion: "2025-06-18", clientInfo: { name: "test", version: "1" }, capabilities: {},
        });
        assert.equal(info.result.protocolVersion, "2025-06-18");
        await rpc("notifications/initialized", {}, true);
        assert.deepEqual((await rpc("tools/list")).result.tools.map((t: { name: string }) => t.name).sort(),
            ["bc2_load", "bc2_pack", "bc2_search", "bc2_status"]);
        assert.equal((await rpc("tools/call", { name: "bc2_forget" })).error.code, -32602);
        assert.equal((await rpc("tools/call", { name: "bc2_load", arguments: { path: "PRIVATE" } })).error.code, -32602);
        assert.equal((await tool("bc2_search", { query: "inesistente" })).code, "NO_MATCH");
        const query = "Girasole";
        const hits = await tool("bc2_search", { query });
        assert.equal(hits.value.length, 1);
        const [{ ref, revision, sha256 }] = hits.value;
        assert.equal((await tool("bc2_load", { ref, revision: revision + 1 })).code, "STALE_REVISION");
        const page = (await tool("bc2_load", { ref, revision })).value;
        assert.equal(page.authority, "data");
        assert.match(page.text, /Girasole.*17:40.*[0-9a-f]{10}\./);
        assert.equal(createHash("sha256").update(page.text).digest("hex"), sha256);
        const pack = await tool("bc2_pack", { query, maxTokens: 1024 });
        assert.equal(JSON.parse(pack.value.json).evidence[0].text, page.text);
        assert.ok((await tool("bc2_status")).value.loads > 0);
        return sha256;
    } finally {
        proc.stdin.end();
        assert.equal((await closed)[0], 0);
    }
}

test("BC2 preview MCP exposes four read tools and a new verification code per server process", async () => {
    assert.notEqual(await roundtrip(), await roundtrip());
});
function run(...args: string[]) {
    return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", windowsHide: true, timeout: 15000 });
}

test("BC2 preview reads the indexed example with a citation and verifies the recovered bytes", () => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Girasole.*17:40/);
    assert.match(result.stdout, /SHA-256 [a-f0-9]{64}/);
    assert.doesNotMatch(result.stdout, /Orchidea/);
});

test("BC2 preview keeps the query out of console diagnostics and has no path or command input", () => {
    const miss = run("cerca", "PRIVATE_NO_MATCH");
    assert.equal(miss.status, 0, miss.stderr);
    assert.match(miss.stdout, /Nessun risultato/);
    assert.doesNotMatch(miss.stdout + miss.stderr, /PRIVATE_NO_MATCH/);
    for (const args of [["claude", "--help"], ["codex", "--help"], ["--stdio", "PRIVATE_PATH"], ["cerca", ""]]) {
        const invalid = run(...args);
        assert.equal(invalid.status, 2);
        assert.doesNotMatch(invalid.stdout + invalid.stderr, /PRIVATE_PATH/);
    }
});
