// Run on a trusted checkout after the ordinary offline build. The two
// reviewed root configurations must still match the source being audited.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, realpathSync, writeFileSync, mkdtempSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, relative, sep, dirname, join } from "node:path";
import { build } from "tsup";
import configs from "../tsup.config.ts";
const sha = (v) => createHash("sha256").update(v).digest("hex");
const digest = (f) => sha(readFileSync(f, "utf8").replaceAll("\r\n", "\n"));
const json = (p) => JSON.parse(readFileSync(p, "utf8"));
const slash = (p) => p.split(sep).join("/");
const local = (p) => slash(relative(".", p));
const root = realpathSync(".");
assert.equal(realpathSync("tmp"), resolve(root, "tmp"));
const outDir = local(mkdtempSync("tmp/bc2-notices-"));
assert.equal(configs.length, 2);
const locks = json("package-lock.json").packages;
const packages = new Map(),
    intermediates = new Set();
function inspect(file, intermediate) {
    if (/^(?:kernel|pi-subagents)\/dist\/.*\.js$/.test(file)) {
        if (intermediates.has(file)) return;
        intermediates.add(file);
        const map = json(file + ".map");
        for (const source of map.sources) inspect(local(resolve(dirname(file), source)), true);
        return;
    }
    if (!file.includes("node_modules/")) return;
    const match = /^((?:node_modules\/(?:@[^/]+\/)?[^/]+\/)*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file);
    assert.ok(match, file);
    const path = match[1];
    assert.ok(locks[path] && !locks[path].link, path);
    let entry = packages.get(path);
    if (!entry) packages.set(path, (entry = { files: new Set(), intermediate: false }));
    entry.files.add(file);
    if (intermediate) entry.intermediate = true;
}
for (const config of configs) {
    const [format] = config.format;
    await build({ ...config, clean: false, outDir, config: false, metafile: true, silent: true });
    const meta = json(join(outDir, "metafile-" + format + ".json"));
    for (const [output, info] of Object.entries(meta.outputs)) {
        assert.ok(output.startsWith(outDir + "/"));
        for (const [file, row] of Object.entries(info.inputs)) if (row.bytesInOutput > 0) inspect(file, false);
    }
}
function js(dir) {
    return readdirSync(dir, { recursive: true })
        .map(slash)
        .filter((p) => p.endsWith(".js"))
        .sort();
}
// The ordinary postbuild writes a public Pi alias outside esbuild.
// Check the fixed bytes as a distinct output without running the script.
writeFileSync(join(outDir, "agent/billion-context.js"), 'export { default } from "./pi-native.js";\n', { flag: "wx" });
assert.deepEqual(js(outDir), js("dist"));
const outputs = js("dist").map((file) => ({
    file: "dist/" + file,
    sha256: sha(readFileSync("dist/" + file)),
    rebuild: sha(readFileSync(join(outDir, file))),
}));
const inputs = [...packages.keys()].sort().map((path) => {
    const { version, integrity, license } = locks[path];
    assert.equal(json(path + "/package.json").version, version);
    const { files, intermediate } = packages.get(path);
    const notices = readdirSync(path)
        .filter((f) => /^(?:license|licence|notice|copying)(?:[.-]|$)/i.test(f) && lstatSync(path + "/" + f).isFile())
        .sort()
        .map((name) => ({ name, sha256: sha(readFileSync(path + "/" + name)) }));
    return { path, version, integrity, license, files: files.size, intermediate, notices };
});
const data = {
    generator: digest(new URL(import.meta.url)),
    config: digest("tsup.config.ts"),
    node: process.version,
    tsup: json("node_modules/tsup/package.json").version,
    outputs,
    intermediates: [...intermediates].sort(),
    inputs,
};
console.log(
    outputs.length,
    "files",
    outputs.filter((o) => o.sha256 === o.rebuild).length,
    "matched",
    data.intermediates,
);
for (const item of inputs) console.log(item.path, item.version, item.license, item.notices.map((x) => x.name).join());
assert.ok(outputs.every((o) => o.sha256 === o.rebuild));
writeFileSync(process.argv[2] ?? "audit/bundle-inputs.json", JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
