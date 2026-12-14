// Controlled Responses server for the optional cross-client integration check.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
import { nativeCodex } from "../prova-bc2.mjs";

function reply(res, item, id) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type, fields) =>
    res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n");
  send("response.created", { response: { id, status: "in_progress", output: [] } });
  const tool = item.type === "function_call";
  const refs = { item_id: item.id, output_index: 0 };
  send("response.output_item.added", {
    output_index: 0,
    item: tool ? { ...item, arguments: "" } : { ...item, content: [] },
  });
  if (tool) {
    send("response.function_call_arguments.delta", { ...refs, delta: item.arguments });
    send("response.function_call_arguments.done", { ...refs, arguments: item.arguments });
  } else {
    const part = item.content[0];
    send("response.content_part.added", { ...refs, content_index: 0, part: { ...part, text: "" } });
    send("response.output_text.delta", { ...refs, content_index: 0, delta: part.text });
    send("response.output_text.done", { ...refs, content_index: 0, text: part.text });
    send("response.content_part.done", { ...refs, content_index: 0, part });
  }
  send("response.output_item.done", { output_index: 0, item });
  send("response.completed", {
    response: {
      id,
      status: "completed",
      output: [item],
      usage: { input_tokens: 1000, output_tokens: 30, total_tokens: 1030 },
    },
  });
  res.end("data: [DONE]\n\n");
}

export async function codexNote({ cwd, home, env, note, write, readRevision = 1, analyzeNotes = false }) {
  let calls = 0,
    verified = false,
    failed = false;
  const steps = [
    { server: "bili", name: "acp_status", args: {} },
    write
      ? { server: "bc2_memory", name: "bc2_remember", args: { text: note } }
      : analyzeNotes
        ? { server: "bc2_memory", name: "bc2_analyze", args: { operation: "count", query: "Tramontana" } }
        : { server: "bc2_memory", name: "bc2_search", args: { query: "Tramontana" } },
  ];
  const hash = createHash("sha256").update(note).digest("hex");
  const model = "qwen3.8-27b";
  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url.endsWith("/models")) {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
        return;
      }
      assert.ok(++calls <= 6 && req.headers.authorization === "Bearer synthetic");
      assert.ok(req.url.endsWith("/responses"));
      let body = "";
      for await (const part of req) {
        body += part;
        assert.ok(body.length < 1500000);
      }
      const request = JSON.parse(body);
      const tools = (server) =>
        request.tools.find((t) => t.name === "mcp__" + server)?.tools?.map((t) => t.name) ?? [];
      for (const t of ["compress", "decompress", "acp_status"]) assert.ok(tools("bili").includes(t));
      assert.equal(tools("bc2_memory").includes("bc2_remember"), write);
      assert.equal(tools("bc2_memory").includes("bc2_analyze"), analyzeNotes);
      const prev = steps[calls - 2];
      if (prev) {
        const result = request.input.find(
          (x) => x.type === "function_call_output" && x.call_id === "call_" + (calls - 1),
        );
        const marker = /^<acp [^>]+>m\d+<\/acp>\n/;
        assert.match(result.output, marker);
        if (prev.name === "acp_status") assert.match(result.output, /CONTEXT BREAKDOWN/);
        else {
          const parts = JSON.parse(result.output.replace(marker, ""));
          const { ok, value } = JSON.parse(parts.at(-1).text);
          assert.ok(ok);
          if (prev.name === "bc2_remember") {
            assert.ok(value.revision === 1 && value.verified === false && !value.duplicate);
            assert.match(value.id, /^[a-f0-9-]{36}$/);
          } else if (prev.name === "bc2_analyze") {
            assert.equal(value.revision, readRevision);
            assert.equal(value.status, "exact");
            assert.deepEqual(value.counts, { perStep: [1], any: 1, all: 1 });
            steps.push({ server: "bc2_memory", name: "bc2_search", args: { query: "Tramontana" } });
          } else if (prev.name === "bc2_search") {
            assert.equal(value.length, 1);
            const [{ ref, revision, sha256 }] = value;
            assert.ok(revision === readRevision && sha256 === hash && /^[a-f0-9]{64}$/.test(ref));
            steps.push({ server: "bc2_memory", name: "bc2_load", args: { ref, revision } });
          } else {
            assert.equal(prev.name, "bc2_load");
            assert.ok(value.text === note && value.authority === "data");
          }
        }
      }
      const step = steps[calls - 1];
      if (step) {
        assert.ok(tools(step.server).includes(step.name));
        reply(
          res,
          {
            type: "function_call",
            id: "fc_" + calls,
            call_id: "call_" + calls,
            name: step.name,
            namespace: "mcp__" + step.server,
            arguments: JSON.stringify(step.args),
            status: "completed",
          },
          "resp_" + calls,
        );
      } else {
        assert.equal(calls, write ? 3 : analyzeNotes ? 5 : 4);
        verified = true;
        reply(
          res,
          {
            type: "message",
            id: "msg_done",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "Done" }],
          },
          "resp_" + calls,
        );
      }
    } catch (e) {
      failed = true;
      console.log(
        "fixture",
        e.name,
        e.stack
          ?.split("\n")
          .find((x) => x.includes("codex-note.mjs"))
          ?.split(":")
          .slice(-2)
          .join(":"),
      );
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const codex = join(home, "codex");
    mkdirSync(codex);
    writeFileSync(
      join(codex, "config.toml"),
      [
        'model = "' + model + '"',
        'model_provider = "localfake"',
        "model_context_window = 60000",
        "check_for_update_on_startup = false",
        "[analytics]",
        "enabled = false",
        "[model_providers.localfake]",
        'name = "OpenAI"',
        'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
        'wire_api = "responses"',
        'env_key = "BC2_FAKE_KEY"',
        "request_max_retries = 0",
        "stream_max_retries = 0",
      ].join("\n"),
    );
    const local = {
      ...env,
      CODEX_HOME: codex,
      BILI_CLIENT_BIN: nativeCodex(),
      BC2_FAKE_KEY: "synthetic",
      BILI_LAUNCHER_MODEL_WINDOWS: JSON.stringify({ [model]: 60000 }),
      RUST_LOG: "error",
    };
    delete local.BILI_CLAUDE_UPSTREAM;
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) delete local[key];
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../memory.mjs", import.meta.url)),
        "codex",
        "--compress",
        ...(analyzeNotes ? ["--analyze-notes"] : []),
        "--project",
        cwd,
        ...(write ? ["--write"] : []),
        "--",
        "app-server",
      ],
      { env: local, cwd, windowsHide: true, stdio: "pipe", timeout: 35000 },
    );
    const done = once(child, "close");
    child.stderr.resume();
    const send = (o) => child.stdin.write(JSON.stringify(o) + "\n");
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "bc2-offline", version: "1" } } });
    let threadId,
      accepted = 0;
    const timer = setTimeout(() => child.stdin.end(), 18000);
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        const msg = JSON.parse(line);
        if (msg.error) throw new Error("client error " + msg.error.code);
        if (msg.method && msg.id != null) {
          const p = msg.params;
          assert.equal(msg.method, "mcpServer/elicitation/request");
          const expected = steps[accepted];
          assert.ok(expected && accepted === calls - 1 && threadId && p.threadId === threadId);
          assert.equal(p.serverName, expected.server);
          assert.ok(p.mode === "form" && p._meta?.codex_approval_kind === "mcp_tool_call");
          assert.equal(p._meta.tool_name, expected.name);
          assert.deepEqual(p._meta.tool_params, expected.args);
          assert.deepEqual(p.requestedSchema, { type: "object", properties: {} });
          accepted++;
          send({ id: msg.id, result: { action: "accept", content: {} } });
        } else if (msg.id === 1) {
          send({ method: "initialized" });
          send({
            id: 2,
            method: "thread/start",
            params: { cwd, ephemeral: true, sandbox: "read-only", approvalPolicy: "on-request" },
          });
        } else if (msg.id === 2) {
          threadId = msg.result.thread.id;
          send({
            id: 3,
            method: "turn/start",
            params: {
              threadId,
              input: [
                {
                  type: "text",
                  text: write ? "Save the synthetic project note." : "Read the synthetic project note.",
                },
              ],
            },
          });
        } else if (msg.method === "turn/completed") {
          assert.equal(msg.params.turn.status, "completed");
          break;
        }
      }
    } finally {
      clearTimeout(timer);
      child.stdin.end();
    }
    const [code] = await done;
    console.log({ code, calls, verified, failed });
    assert.ok(!failed && verified && accepted === steps.length && code === 0);
    assert.equal(readdirSync(join(home, ".bc2-context-lab")).filter((x) => x.endsWith(".sqlite")).length, 1);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
