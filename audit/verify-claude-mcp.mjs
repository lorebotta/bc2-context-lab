import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync } from "node:fs";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { clientCommand } from "../prova-bc2.mjs";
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
  name = (t) => "mcp__bc2_memory__bc2_" + t,
  note = "Tramontana " + randomUUID();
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
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ input_tokens: 16 }));
      return;
    }
    const tools =
      r.tools?.map((x) => x.name).filter((n) => n.includes("bc2")) ?? [];
    const results = r.messages
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b) => b.type === "tool_result");
    console.log({ write, tools, results: results.length, stream: r.stream });
    assert.ok(
      tools.includes(name("search")) &&
        tools.includes(name("remember")) === write,
    );
    const item = results.at(-1);
    let tool, args;
    if (!item) {
      tool = write ? "remember" : "search";
      args = write ? { text: note } : { query: "Tramontana" };
    } else {
      assert.ok(!item.is_error);
      const result = JSON.parse(
        typeof item.content === "string" ? item.content : item.content[0].text,
      );
      assert.ok(result.ok);
      if (write) saved = result.value.verified === false && !!result.value.id;
      else if (results.length === 1) {
        tool = "load";
        const [{ ref, revision }] = result.value;
        args = { ref, revision };
      } else
        verified =
          result.value.authority === "data" && result.value.text === note;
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
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(m));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type, fields) =>
      res.write(
        "event: " +
          type +
          "\ndata: " +
          JSON.stringify({ type, ...fields }) +
          "\n\n",
      );
    send("message_start", {
      message: { ...m, stop_reason: null, content: [] },
    });
    send("content_block_start", {
      index: 0,
      content_block: tool
        ? { ...content, input: {} }
        : { type: "text", text: "" },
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
try {
  for (write of [true, false]) {
    const [bin, flags] = clientCommand("claude", { cwd, write });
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
        ["search", "load", ...(write ? ["remember"] : [])].map(name).join(","),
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
} finally {
  server.closeAllConnections();
  server.close();
}
