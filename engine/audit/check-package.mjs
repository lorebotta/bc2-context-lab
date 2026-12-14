// Run from a trusted checkout after npm run build. This command checks
// the current package and never updates the committed audit receipts.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateManifest, validateConsumers, validatePostbuild, validatePackedImports } from "./current-package.mjs";

const options = { encoding: "utf8", windowsHide: true, timeout: 90000, maxBuffer: 4 * 1024 * 1024 };
const args = ["pack", "--dry-run", "--ignore-scripts", "--offline", "--json"];
const listing =
    process.platform === "win32"
        ? execFileSync("cmd.exe", ["/d", "/c", "npm.cmd", ...args], options)
        : execFileSync("npm", args, options);
const manifest = JSON.parse(listing);
validateManifest(JSON.parse(readFileSync("package.json", "utf8")), manifest);
const imports = validatePackedImports(manifest[0], (path) => readFileSync(path, "utf8"));
validatePostbuild({
    shim: readFileSync("dist/agent/billion-context.js", "utf8"),
    snapshot: readFileSync("dist/registry-snapshot.json"),
    source: readFileSync("src/registry-snapshot.json"),
    stamp: JSON.parse(readFileSync("dist/build-info.json", "utf8")),
});
const path = join(tmpdir(), "bc2-manifest-" + randomUUID() + ".json");
const run = (script, ...flags) =>
    JSON.parse(
        execFileSync(process.execPath, ["--import", "./audit/preload-local.mjs", script, path, ...flags], options),
    );
writeFileSync(path, listing, { flag: "wx", mode: 0o600 });
try {
    const host = run("audit/package-host.mjs");
    const types = run("audit/consumer-types.mjs", "--current");
    const { source, ...expected } = JSON.parse(readFileSync("audit/host-roundtrip.json", "utf8"));
    validateConsumers(manifest[0].entryCount, host, types, expected);
    console.log(
        JSON.stringify({
            files: host.packed,
            ...imports,
            api: host.api.length,
            host: host.entry,
            plugin: host.plugin,
            typescript: types.ts,
            diagnostics: types.valid.length,
            rejections: types.rejections.length,
            modelCalls: host.outcome.modelCalls,
        }),
    );
} finally {
    unlinkSync(path);
}
