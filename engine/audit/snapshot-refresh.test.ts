import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const preload = new URL("./preload-local.mjs", import.meta.url).href;
for (const catalog of ["registry", "codex-models"]) {
    for (const mode of ["proxy", "fallback", "failure", "invalid", "http"]) {
        test(`${catalog} refresh keeps proxy and error text private on ${mode}`, (t) => {
            const root = mkdtempSync(join(tmpdir(), "bc2-refresh-"));
            t.after(() => rmSync(root, { recursive: true, force: true }));
            mkdirSync(join(root, "scripts"));
            mkdirSync(join(root, "src"));
            const script = `scripts/update-${catalog}-snapshot.mjs`;
            copyFileSync(script, join(root, script));
            const target = join(root, "src", catalog + "-snapshot.json");
            writeFileSync(target, "previous\n");
            const stub = join(root, "node_modules", "undici");
            mkdirSync(stub, { recursive: true });
            writeFileSync(join(stub, "package.json"), '{"type":"module","exports":"./index.js"}');
            writeFileSync(join(stub, "index.js"), "export class ProxyAgent { constructor({uri}) { this.uri = uri; } }");
            const payload = catalog === "registry"
                ? { models: { m: {} }, providers: { p: { models: { m: { cost: { input: 1 } }, n: { cost: { input: 0 } } } } } }
                : { models: [{ slug: "m", context_window: 8192, irrelevant: "drop" }] };
            const probe = `
                const mode = process.argv[1];
                globalThis.fetch = async (_, {dispatcher}) => {
                    if (dispatcher?.uri === process.env.HTTPS_PROXY) {
                        console.log("fixture-proxy");
                        if (mode !== "proxy") throw new Error("PROXY_ERROR_CANARY");
                    } else {
                        console.log("fixture-direct");
                        if (mode === "failure") throw new Error("BODY_CANARY");
                        if (mode === "http") return { ok: false, status: 503, statusText: "STATUS_CANARY" };
                    }
                    return { ok: true, json: async () => mode === "invalid" ? null : ${JSON.stringify(payload)} };
                };
                await import("./${script}");
            `;
            const run = spawnSync(process.execPath, ["--import", preload, "--input-type=module", "-e", probe, mode], {
                cwd: root,
                env: { SystemRoot: process.env.SystemRoot, HTTPS_PROXY: "http://user:URL_CANARY@proxy.invalid:8080" },
                encoding: "utf8", windowsHide: true, timeout: 10000,
            });
            const failed = mode === "failure" || mode === "invalid" || mode === "http";
            assert.equal(run.status, failed ? 1 : 0);
            if (mode === "http") assert.match(run.stderr, /HTTP 503/);
            assert.match(run.stdout, /fixture-proxy/);
            assert.equal(run.stdout.includes("fixture-direct"), mode !== "proxy");
            const bytes = readFileSync(target, "utf8");
            if (failed) assert.equal(bytes, "previous\n");
            else {
                const data = JSON.parse(bytes);
                assert.equal(data.count, 1);
                if (catalog === "registry") assert.deepEqual(data.costs, { "p/m": { input: 1 } });
                else assert.deepEqual(data.models, [{ slug: "m", contextWindow: 8192 }]);
            }
            assert.ok(![bytes, run.stdout, run.stderr].some((s) => s.includes("CANARY")), "sensitive marker in output");
        });
    }
}
