import { mkdtempSync, mkdirSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectMemory } from "../src/project-memory.ts";
import assert from "node:assert/strict";

// Only for a standalone benchmark process or an isolated node:test worker.
export function isolatedProject() {
  // Match the native path used by the archive even when TEMP uses a
  // different case or an abbreviated Windows user directory.
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "bc2-archive-"));
  const cwd = join(home, "project");
  mkdirSync(cwd);
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  function resetHome() {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  process.env.HOME = process.env.USERPROFILE = home;
  try {
    const writer = projectMemory(cwd, true);
    const dir = join(home, ".bc2-context-lab");
    const files = readdirSync(dir).filter((f) => f.endsWith(".sqlite"));
    assert.equal(files.length, 1);
    return {
      writer,
      cwd,
      file: join(dir, files[0]),
      reader: () => projectMemory(cwd, false),
      restore() {
        try {
          writer.close();
        } finally {
          resetHome();
        }
        unlinkSync(join(dir, files[0]));
        rmdirSync(dir);
        rmdirSync(cwd);
        rmdirSync(home);
      },
    };
  } catch (e) {
    resetHome();
    throw e;
  }
}

export async function connect(store: ReturnType<typeof projectMemory>) {
  const session = store.connect();
  let id = 0;
  async function rpc(method: string, params = {}, notification = false, raw = false) {
    const frame = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", method, params, id: notification ? undefined : ++id }),
    );
    const line = await session.dispatch(frame);
    if (!line) return undefined;
    const response = JSON.parse(line);
    if (raw) return response;
    assert.equal(response.error, undefined);
    return response.result;
  }
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "bc2-offline", version: "1" },
  });
  await rpc("notifications/initialized", {}, true);
  return {
    close: () => session.close(),
    rawCall: (name: string, args = {}) => rpc("tools/call", { name, arguments: args }, false, true),
    cancel: () => rpc("notifications/cancelled", { requestId: id }, true),
    async call(name: string, args = {}) {
      const response = await rpc("tools/call", { name, arguments: args });
      if (!response) return undefined;
      return JSON.parse(response.content[0].text);
    },
  };
}
