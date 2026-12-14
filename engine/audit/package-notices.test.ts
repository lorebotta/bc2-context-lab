import { test } from "node:test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { combined } from "./package-notices.mjs";
import { createHash } from "node:crypto";
const files = ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES"];
const text = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
test("BC2 package includes upstream and local notices without widening the source allowlist", () => {
    const root = JSON.parse(text("package.json"));
    const pin = JSON.parse(text("audit/npm-licenses.json")).pin;
    const upstream = (file: string) =>
        execFileSync("git", ["show", pin + ":" + file], {
            encoding: "utf8",
            env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
        }).replaceAll("\r\n", "\n");
    const base = JSON.parse(upstream("package.json"));
    for (const f of files) assert.ok(root.files.includes(f), f);
    assert.deepEqual(
        root.files.filter((p: string) => !base.files.includes(p)).sort(),
        files.filter((p) => p !== "LICENSE").sort(),
    );
    for (const path of base.files) assert.ok(root.files.includes(path));
    assert.ok(text("THIRD_PARTY_NOTICES").startsWith(combined()));
    for (const f of ["LICENSE", "kernel/LICENSE", "pi-subagents/LICENSE"]) assert.equal(text(f), upstream(f));
    for (const name of ["billion-context", "acp-kernel"]) {
        const link = "https://github.com/ranxianglei/" + name;
        for (const file of ["NOTICE", "docs/bc2/00-indice.md"]) assert.ok(text(file).includes(link));
    }
    assert.match(text("NOTICE"), /Additional Term/);
});
test("BC2 offline pack manifest includes license files and all selected local entries", () => {
    const report = JSON.parse(text("audit/package-notices.json"));
    assert.deepEqual(report.added, files.filter((p) => p !== "LICENSE").sort());
    assert.equal(report.before, 79);
    assert.equal(report.after, report.before + report.added.length);
    assert.deepEqual(report.removed, []);
    assert.deepEqual(
        report.intermediateAdded.filter((s: string) => s.endsWith("README.md")),
        ["audit/README.md", "kernel/README.md", "pi-subagents/README.md"],
    );
    assert.equal(report.distChanged, false);
    assert.equal(report.privateFiles.length, 0);
    assert.equal(report.entriesMissing.length, 0);
    assert.deepEqual(
        report.notices.map((r: { path: string }) => r.path),
        [...files].sort(),
    );
    for (const r of report.notices) {
        // The first pack contained the four original sections. The additional
        // sections and the full current digest are checked in bundle-notices.
        const content = r.path === "THIRD_PARTY_NOTICES" ? combined() : text(r.path);
        assert.equal(Buffer.byteLength(content), r.lfBytes);
        assert.equal(createHash("sha256").update(content).digest("hex"), r.sha256);
    }
});
