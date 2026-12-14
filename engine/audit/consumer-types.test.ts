import test from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
const sha = (file: string) =>
    createHash("sha256").update(readFileSync(file, "utf8").replaceAll("\r\n", "\n")).digest("hex");
test("M19 strict TypeScript consumer sees the six ESM functions and rejects scope changes and unverified data", () => {
    const data = JSON.parse(readFileSync("audit/consumer-types.json", "utf8"));
    const generator = execFileSync("git", ["show", "e4ba10483:audit/consumer-types.mjs"], {
        encoding: "utf8",
        env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    });
    assert.equal(
        data.sources["audit/consumer-types.mjs"],
        createHash("sha256").update(generator.replaceAll("\r\n", "\n")).digest("hex"),
    );
    for (const path of ["audit/consumer-types.mts", "tsup.config.ts", "package.json"])
        assert.equal(data.sources[path], sha(path));
    assert.deepEqual(data.missing, [7016, 7006, 7006, 7006, 2578, 2578, 2578, 2578, 2578]);
    assert.deepEqual(data.valid, []);
    assert.deepEqual(data.rejections, [2339, 2339, 2353, 2322, 2339]);
    assert.equal(data.entry, "dist/index.d.ts");
    assert.deepEqual(data.imports, ["http", "stream", "typescript"]);
    assert.equal(data.javascriptMatches, 51);
    assert.equal(data.files, 82);
    assert.match(data.sha256, /^[a-f0-9]{64}$/);
});
