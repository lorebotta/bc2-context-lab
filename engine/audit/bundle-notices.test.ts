import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { combined } from "./package-notices.mjs";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const text = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
test("BC2 nested tar maps are checked as sources and separate from npm version claims", () => {
    const data = JSON.parse(text("audit/bundle-notices.json"));
    assert.equal(data.generator, sha(text("audit/bundle-notices.mjs")));
    assert.equal(data.nested.length, 6);
    assert.equal(new Set(data.nested.map((x: { file: string }) => x.file)).size, 6);
    for (const row of data.nested) {
        assert.match(row.source, /^[a-f0-9]{64}$/);
        assert.equal(row.source, row.installedMap);
    }
    assert.deepEqual([...new Set(data.nested.map((row: { pkg: string }) => row.pkg))].sort(), [
        "@isaacs/fs-minipass",
        "chownr",
        "minipass",
        "minizlib",
        "yallist",
    ]);
});
test("BC2 gathered notices account for every observed input, including a declared gap", () => {
    const data = JSON.parse(text("audit/bundle-notices.json"));
    const upstream = JSON.parse(text("audit/bundle-inputs.json"));
    const all = new Set([
        ...upstream.inputs.map((p: { path: string }) => p.path),
        ...data.nested.map((p: { pkg: string }) => "node_modules/" + p.pkg),
    ]);
    assert.equal(all.size, 16);
    const output = text("THIRD_PARTY_NOTICES").split("\n==== @earendil-works/pi-tui 0.83.0 / repository LICENSE ====\n")[0];
    assert.equal(sha(output), data.sha256);
    assert.ok(output.startsWith(combined()));
    assert.equal(data.notices.length, 15);
    assert.deepEqual(data.missing, ["node_modules/@earendil-works/pi-tui"]);
    const lock = JSON.parse(text("package-lock.json")).packages;
    for (const entry of data.notices) {
        assert.ok(all.delete(entry.path));
        assert.equal(lock[entry.path].version, entry.version);
        assert.equal(lock[entry.path].license, entry.license);
        const item = upstream.inputs.find((x: { path: string }) => x.path === entry.path);
        if (item) assert.equal(item.notices[0].sha256, entry.raw);
        const section = output.slice(entry.start, entry.end);
        assert.equal(sha(section), entry.normalized);
        assert.ok(section.length > 400);
    }
    assert.deepEqual([...all], data.missing);
});
