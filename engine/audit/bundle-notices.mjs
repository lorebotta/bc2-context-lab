import { combined } from "./package-notices.mjs";
import { readFileSync, readdirSync, writeFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const lf = (bytes) => new TextDecoder("utf-8", { fatal: true }).decode(bytes).replaceAll("\r\n", "\n");
const json = (f) => JSON.parse(lf(readFileSync(f)));
const root = realpathSync(".");
function local(path) {
    assert.equal(realpathSync(path), resolve(root, path));
    return readFileSync(path);
}
const lock = json("package-lock.json").packages;
const inventory = json("audit/bundle-inputs.json");
const observed = new Map(inventory.inputs.map((p) => [p.path, p]));
const sources = JSON.parse(lf(local("node_modules/tar/dist/esm/index.min.js.map")));
const nested = [];
const paths = new Set(observed.keys());
for (const [i, name] of sources.sources.entries()) {
    if (!name.includes("node_modules/")) continue;
    const m = /^\.\.\/\.\.\/node_modules\/((?:@[a-z-]+\/)?[a-z-]+)\/src\/([a-z-]+)\.ts$/.exec(name);
    assert.ok(m, name);
    const [, pkg, stem] = m;
    const path = "node_modules/" + pkg;
    assert.ok(lock[path] && Object.hasOwn(lock["node_modules/tar"].dependencies, pkg));
    const map = JSON.parse(lf(local(path + "/dist/esm/" + stem + ".js.map")));
    const source = sources.sourcesContent[i];
    assert.ok(source.length > 0);
    const index = map.sources.indexOf("../../src/" + stem + ".ts");
    assert.ok(index >= 0, name);
    const installed = map.sourcesContent[index];
    assert.equal(sha(installed), sha(source), name);
    nested.push({ file: name, pkg, source: sha(source), installedMap: sha(installed) });
    paths.add(path);
}
let output =
    combined() +
    "\n\n==== Additional notices from local build inputs ====\n\n" +
    "These notices cover the observed packages listed below. Matches for sources\n" +
    "inside the tar bundle refer to the local copies with matching source text.\n" +
    "The versions identify the installed packages. Distribution review is pending.\n";
const notices = [],
    missing = [];
for (const path of [...paths].sort()) {
    assert.match(path, /^node_modules\/(?:@[a-z-]+\/)?[a-z-]+$/);
    const { version, license } = lock[path];
    const pkg = JSON.parse(lf(local(path + "/package.json")));
    assert.equal(version, pkg.version);
    assert.equal(license, pkg.license);
    const names = readdirSync(path).filter((f) => /^(?:license|licence|notice|copying)(?:[.-]|$)/i.test(f));
    if (!names.length) {
        missing.push(path);
        output += "\n" + pkg.name + " " + version + " declares " + license + ". No license file in this local copy.\n";
        continue;
    }
    assert.equal(names.length, 1);
    const file = names[0];
    const raw = local(path + "/" + file);
    if (observed.has(path)) assert.equal(sha(raw), observed.get(path).notices[0].sha256);
    const content =
        lf(raw)
            .replace(/[ \t]+$/gm, "")
            .replace(/\n+$/, "") + "\n";
    output += "\n==== " + pkg.name + " " + version + " / " + file + " ====\n\n";
    const start = output.length;
    output += content;
    notices.push({ path, version, license, file, raw: sha(raw), normalized: sha(content), start, end: output.length });
}
const data = {
    generator: sha(lf(readFileSync(new URL(import.meta.url)))),
    nested,
    notices,
    missing,
    sha256: sha(output),
};
const [texts, report] = process.argv.slice(2);
assert.ok(texts && report);
writeFileSync(texts, output, { flag: "wx" });
writeFileSync(report, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
console.log(notices.length, "notices", nested.length, "nested sources", missing);
