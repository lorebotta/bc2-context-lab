// Opt-in local checks with isolated homes. No chat prompts or model calls. Synthetic notes only.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { clientCommand } from "../prova-bc2.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const expected = ["bc2_load", "bc2_pack", "bc2_search", "bc2_status"];
const memory = process.argv.includes("--memory");
const key = memory ? "bc2_memory" : "bc2_demo";
if (memory) expected.push("bc2_remember");
function verifyNote(receipt, page) {
    assert.equal(page.authority, "data");
    assert.match(page.text, /Girasole.*17:40.*[0-9a-f]{10}\./);
    assert.equal(createHash("sha256").update(page.text).digest("hex"), receipt.sha256);
}
async function codexRead(call, cwd) {
    const { thread } = await call(20, "thread/start", { cwd, ephemeral: true, sandbox: "read-only" });
    const invoke = async (id, tool, args) => {
        const answer = await call(id, "mcpServer/tool/call", {
            threadId: thread.id, server: key, tool, arguments: args,
        });
        assert.ok(!answer.isError);
        const result = JSON.parse(answer.content[0].text);
        assert.equal(result.ok, true);
        return result.value;
    };
    if (memory) {
        const saved = await invoke(23, "bc2_remember", { text: "Girasole alle 17:40. Codice 0123456789." });
        assert.equal(saved.verified, false);
    }
    const [hit] = await invoke(21, "bc2_search", { query: "Girasole" });
    const page = await invoke(22, "bc2_load", { ref: hit.ref, revision: hit.revision });
    verifyNote(hit, page);
    console.log("codex: search, load, digest OK");
}
async function check(client) {
    const home = mkdtempSync(join(tmpdir(), "bc2 client test "));
    const cwd = join(home, "project");
    mkdirSync(cwd);
    const [command, flags] = clientCommand(client, memory ? { cwd, write: true } : undefined);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(PATH|SystemRoot|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|LANG|TERM)$/i.test(key)));
    const dead = "http://127.0.0.1:1";
    Object.assign(env, {
        HOME: home, USERPROFILE: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: home,
        APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
        ANTHROPIC_API_KEY: "synthetic", ANTHROPIC_BASE_URL: dead, OPENAI_BASE_URL: dead,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
        HTTP_PROXY: dead, HTTPS_PROXY: dead, ALL_PROXY: dead, NO_PROXY: "localhost,127.0.0.1",
    });
    const codex = client === "codex";
    const args = codex
        ? [...flags, "-c", "check_for_update_on_startup=false", "-c", "analytics.enabled=false", "app-server"]
        : [...flags, "--bare", "--print", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"];
    const proc = spawn(command, args, { env, cwd, windowsHide: true, stdio: "pipe" });
    const done = once(proc, "close");
    const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
    proc.stderr.resume();
    const timer = setTimeout(() => proc.stdin.end(), 20000);
    const send = msg => proc.stdin.write(JSON.stringify(msg) + "\n");
    async function call(id, method, params = {}) {
        send(codex ? { id, method, params } :
            { type: "control_request", request_id: String(id), request: { subtype: method, ...params } });
        for (;;) {
            const line = await lines.next();
            if (line.done) throw new Error(client + " closed before " + method);
            const msg = JSON.parse(line.value);
            if (codex && msg.id === id) {
                if (msg.error) throw new Error(method + " " + msg.error.code);
                return msg.result;
            }
            if (!codex && msg.type === "control_response" && msg.response.request_id === String(id)) {
                if (msg.response.subtype !== "success") throw new Error(method + " rejected");
                return msg.response.response;
            }
        }
    }
    try {
        await call(1, "initialize", codex ? { clientInfo: { name: "bc2-preview", version: "1" } } : {});
        if (codex) send({ method: "initialized" });
        for (let id = 2; id < 12; id++) {
            const answer = await call(id, codex ? "mcpServerStatus/list" : "mcp_status");
            const server = (codex ? answer.data : answer.mcpServers)?.find(s => s.name === key);
            const names = Array.isArray(server?.tools) ? server.tools.map(tool => tool.name) : Object.keys(server?.tools ?? {});
            console.log(JSON.stringify({ client, status: server?.status, tools: names }));
            if (names.length === expected.length && expected.every(name => names.includes(name))) {
                if (codex && process.argv.includes("--roundtrip")) await codexRead(call, cwd);
                return;
            }
            await new Promise(resolve => setTimeout(resolve, 400));
        }
        throw new Error(client + " missing tools");
    } finally {
        clearTimeout(timer);
        proc.stdin.end();
        const kill = setTimeout(() => proc.kill(), 5000);
        const [code] = await done;
        clearTimeout(kill);
        console.log(client, "exit", code);
        if (code !== 0) process.exitCode = 1;
    }
}
for (const client of ["codex", "claude"]) {
    try { await check(client); } catch (error) {
        console.error(client, error.message);
        process.exitCode = 1;
    }
}
