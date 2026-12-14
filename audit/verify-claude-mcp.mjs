import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync } from "node:fs";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { clientCommand } from "../prova-bc2.mjs";
import { codexNote } from "./codex-note.mjs";
import { projectMemory } from "../src/project-memory.ts";
// Opt-in check for an installed Claude Code CLI. Use isolated temporary state.
const home = mkdtempSync(join(tmpdir(), "bc2-claude-")),
  cwd = join(home, "project");
mkdirSync(cwd);
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(PATH|SystemRoot|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|LANG|TERM)$/i.test(key),
  ),
);
const dead = "http://127.0.0.1:1",
  name = (t) => "mcp__bc2_memory__bc2_" + t;
let note = "Tramontana " + randomUUID();
const correct = process.argv.includes("--correct");
const analyzeNotes = process.argv.includes("--analyze-notes");
const readRevision = correct ? 3 : 1;
const handoff = process.argv.includes("--handoff");
const reverse = process.argv.includes("--reverse");
assert.ok(!(handoff && reverse));
const combined = handoff || reverse || process.argv.includes("--combined");
let calls = 0,
  write = true,
  saved = false,
  verified = false,
  error = false;
// Local Messages fixture. Reject requests unless they carry our synthetic key.
const server = createServer(async (req, res) => {
  try {
    assert.ok(++calls < 14 && req.headers["x-api-key"] === "synthetic");
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      assert.ok(body.length < 1000000);
    }
    const r = JSON.parse(body);
    if (req.url.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ input_tokens: 16 }));
      return;
    }
    const tools = r.tools?.map((x) => x.name).filter((n) => n.includes("bc2")) ?? [];
    if (combined) {
      const names = r.tools.map((x) => x.name);
      for (const t of ["compress", "decompress", "acp_status"]) assert.ok(names.includes("mcp__bili__" + t));
    }
    const results = r.messages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b) => b.type === "tool_result");
    assert.deepEqual(
      tools.sort(),
      ["search", "load", "pack", "status", ...(write ? ["remember"] : []), ...(analyzeNotes ? ["analyze"] : [])].map(name).sort(),
    );
    const item = results.at(-1);
    let tool, args;
    if (!item) {
      tool = write ? "remember" : analyzeNotes ? "analyze" : "search";
      args = write ? { text: note } : { query: "Tramontana", ...(analyzeNotes ? { operation: "find" } : {}) };
    } else {
      assert.ok(!item.is_error);
      const body = typeof item.content === "string" ? item.content : item.content[0].text;
      const marker = /^<acp [^>]+>m\d+<\/acp>\n/;
      assert.equal(marker.test(body), combined);
      const result = JSON.parse(body.replace(marker, ""));
      assert.ok(result.ok);
      if (write)
        saved =
          result.value.verified === false &&
          !result.value.duplicate &&
          result.value.revision === 1 &&
          !!result.value.id;
      else if (results.length === 1) {
        tool = "load";
        const hits = analyzeNotes ? result.value.steps[0].matches : result.value;
        assert.equal(hits.length, 1);
        const ref = hits[0].ref;
        const revision = analyzeNotes ? result.value.revision : hits[0].revision;
        assert.equal(revision, readRevision);
        args = { ref, revision };
      } else verified = result.value.authority === "data" && result.value.text === note;
    }
    const content = tool
      ? {
          type: "tool_use",
          id: "toolu_test" + calls,
          name: name(tool),
          input: args,
        }
      : { type: "text", text: "Done" };
    const m = {
      type: "message",
      id: "msg_test" + calls,
      role: "assistant",
      model: r.model,
      usage: { input_tokens: 32, output_tokens: 8 },
      content: [content],
      stop_reason: tool ? "tool_use" : "end_turn",
      stop_sequence: null,
    };
    if (!r.stream) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(m));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type, fields) =>
      res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n");
    send("message_start", {
      message: { ...m, stop_reason: null, content: [] },
    });
    send("content_block_start", {
      index: 0,
      content_block: tool ? { ...content, input: {} } : { type: "text", text: "" },
    });
    send("content_block_delta", {
      index: 0,
      delta: tool
        ? { type: "input_json_delta", partial_json: JSON.stringify(args) }
        : { type: "text_delta", text: "Done" },
    });
    send("content_block_stop", { index: 0 });
    send("message_delta", {
      delta: { stop_reason: m.stop_reason, stop_sequence: null },
      usage: { output_tokens: 8 },
    });
    send("message_stop", {});
    res.end();
  } catch (e) {
    error = true;
    console.log("mock failed", e.name, calls);
    res.writeHead(400).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
Object.assign(env, {
  HOME: home,
  USERPROFILE: home,
  CLAUDE_CONFIG_DIR: home,
  APPDATA: home,
  LOCALAPPDATA: home,
  XDG_CONFIG_HOME: home,
  ANTHROPIC_API_KEY: "synthetic",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:" + server.address().port,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING: "1",
  HTTP_PROXY: dead,
  HTTPS_PROXY: dead,
  ALL_PROXY: dead,
  NO_PROXY: "localhost,127.0.0.1",
  MAX_RETRIES: "0",
});
async function freshPort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = String(probe.address().port);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
if (combined) {
  Object.assign(env, {
    BILI_CLIENT_BIN: clientCommand("claude", { cwd, write: false })[0],
    BILI_CLAUDE_UPSTREAM: env.ANTHROPIC_BASE_URL,
    BILI_LAUNCHER_MODEL_WINDOWS: JSON.stringify({ "claude-sonnet-4-5": 60000 }),
    BILLION_CONTEXT_NO_AUTO_UPDATE: "1",
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"),
    GIT_ALLOW_PROTOCOL: "file",
    NODE_OPTIONS: "--import=" + new URL("../engine/audit/preload-local.mjs", import.meta.url).href,
    TEMP: home,
    TMP: home,
  });
}
function correctFixture() {
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = home;
  try {
    assert.equal(homedir(), home);
    const writer = projectMemory(cwd, true);
    try {
      const notes = writer.list();
      assert.ok(notes.length === 1 && notes[0].body === note);
      note = "Tramontana correction " + randomUUID();
      const result = writer.replace(notes[0].id, note);
      assert.ok(result.revision === readRevision && result.id !== notes[0].id);
    } finally { writer.close(); }
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
try {
  for (write of [true, false]) {
    if (!write && correct) correctFixture();
    if (combined) env.ACP_PORT = await freshPort();
    if ((write && handoff) || (!write && reverse)) {
      await codexNote({ cwd, home, env, note, write, readRevision, analyzeNotes });
      if (write) saved = true;
      else verified = true;
      continue;
    }
    const [bin, flags] = combined
      ? [
          process.execPath,
          [
            fileURLToPath(new URL("../memory.mjs", import.meta.url)),
            "claude",
            "--compress",
            ...(analyzeNotes ? ["--analyze-notes"] : []),
            "--project",
            cwd,
            ...(write ? ["--write"] : []),
            "--",
          ],
        ]
      : clientCommand("claude", { cwd, write, analyzeNotes });
    const child = spawn(
      bin,
      [
        ...flags,
        "--bare",
        "--print",
        "--no-session-persistence",
        "--model",
        "claude-sonnet-4-5",
        "--tools",
        "",
        "--allowedTools",
        ["search", "load", ...(write ? ["remember"] : []), ...(analyzeNotes ? ["analyze"] : [])].map(name).join(","),
        "--",
        "Local test.",
      ],
      { cwd, env, stdio: "pipe", windowsHide: true, timeout: 25000 },
    );
    child.stdin.end();
    child.stdout.resume();
    child.stderr.resume();
    const [code] = await once(child, "close");
    console.log({ code, calls, saved, verified, error });
    assert.equal(code, 0);
    assert.ok(!error && saved && (write || verified));
  }
  assert.ok(saved && verified && !error);
  console.log("Exact cross-session note verified.", { combined, handoff, reverse, readRevision, analyzeNotes });
} finally {
  server.closeAllConnections();
  server.close();
}
