import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
const sha = (path: string) =>
    createHash("sha256").update(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).digest("hex");
test("BC2 emitted JavaScript matches the offline rebuild and every third party input is tied to a lockfile", () => {
    const data = JSON.parse(readFileSync("audit/bundle-inputs.json", "utf8"));
    assert.equal(data.generator, sha("audit/bundle-inputs.mjs"));
    // The later type bundle adds a declaration-only configuration. Keep
    // this earlier reconstruction anchored to the actual recorded input.
    const config = execFileSync("git", ["show", "f7963b8b2:tsup.config.ts"], {
        encoding: "utf8",
        env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    });
    assert.equal(data.config, createHash("sha256").update(config.replaceAll("\r\n", "\n")).digest("hex"));
    assert.ok(data.outputs.length > 20);
    assert.equal(data.outputs.length, new Set(data.outputs.map((r: { file: string }) => r.file)).size);
    for (const row of data.outputs) {
        assert.match(row.file, /^dist\/[a-zA-Z0-9_./-]+\.js$/);
        assert.match(row.sha256, /^[a-f0-9]{64}$/);
        assert.equal(row.sha256, row.rebuild);
    }
    const locks = JSON.parse(readFileSync("package-lock.json", "utf8")).packages;
    const paths = new Set();
    for (const entry of data.inputs) {
        assert.ok(!paths.has(entry.path));
        paths.add(entry.path);
        const item = locks[entry.path];
        assert.ok(item);
        assert.equal(item.version, entry.version);
        assert.equal(item.license, entry.license);
        assert.equal(item.integrity, entry.integrity);
        assert.ok(entry.files > 0);
    }
    for (const name of ["typebox", "node-forge", "undici", "semver", "tar", "ws", "jsonc-parser", "fzstd"])
        assert.ok(paths.has("node_modules/" + name), name);
    assert.ok(!paths.has("node_modules/@earendil-works/pi-coding-agent"));
    assert.equal(paths.has("node_modules/jimp"), false);
    assert.ok(data.inputs.find((r: { path: string }) => r.path === "node_modules/typebox").intermediate);
});
