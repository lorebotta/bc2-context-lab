import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
const sha = (path: string) =>
    createHash("sha256").update(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).digest("hex");
test("M19 explicit BC2 consumer path retains every previous package entry and binary", () => {
    const pin = JSON.parse(readFileSync("audit/npm-licenses.json", "utf8")).pin;
    const base = JSON.parse(
        execFileSync("git", ["show", pin + ":package.json"], {
            encoding: "utf8",
            env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
        }),
    );
    const current = JSON.parse(readFileSync("package.json", "utf8"));
    assert.deepEqual(current.exports, { ...base.exports, "./bc2": "./dist/index.js" });
    for (const k of ["bin", "main", "pi", "dsh", "scripts", "version", "dependencies", "optionalDependencies"])
        assert.deepEqual(current[k], base[k]);
});
test("M19 copied package resolves the same scoped host API without an installer or a CLI launch", () => {
    const data = JSON.parse(readFileSync("audit/package-host.json", "utf8"));
    assert.equal(data.generator, sha("audit/package-host.mjs"));
    assert.equal(data.package, sha("package.json"));
    assert.equal(data.sample, sha("audit/host-roundtrip.mjs"));
    const { source, ...historical } = JSON.parse(readFileSync("audit/host-roundtrip.json", "utf8"));
    assert.equal(data.sample, source);
    assert.deepEqual(data.outcome, historical);
    assert.deepEqual(data.api, [
        "compareContextRuns",
        "createByteBpeCounter",
        "createContextOrchestrator",
        "openContextIndex",
        "openRepositoryIndex",
        "restoreContextIndex",
    ]);
    assert.equal(data.packed, 81);
    assert.equal(data.installedDependencies, 0);
    assert.equal(data.entry, "dist/index.js");
    assert.equal(data.plugin, "dist/agent/dsh-native.js");
});
