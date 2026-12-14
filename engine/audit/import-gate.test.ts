import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { tmpdir } from "node:os";

test("upstream import gate follows Git paths and fails when only a test reaches a retired implementation", (t) => {
    const script = resolve("scripts/check-test-import-graph.mjs");
    const parent = realpathSync(tmpdir());
    const cwd = mkdtempSync(join(parent, "bc2-graph-"));
    t.after(() => {
        const absolute = realpathSync(cwd);
        assert.equal(dirname(absolute), parent);
        assert.equal(absolute, cwd);
        assert.ok(basename(absolute).startsWith("bc2-graph-"));
        rmSync(absolute, { recursive: true });
    });
    const env = { ...process.env };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"])
        delete env[key];
    const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
    git("init", "--quiet");
    mkdirSync(join(cwd, "src", "sub"), { recursive: true });
    mkdirSync(join(cwd, "tests"));
    const write = (file: string, content: string) => writeFileSync(join(cwd, file), content);
    write("src/index.ts", 'export { run } from "./sub/main.js";');
    write("src/sub/main.ts", 'export function run(){return import("../live.js")}');
    write("src/live.ts", "export const x = 1;");
    write("src/old.ts", "export const y = 2;");
    write("tests/fixture.ts", 'import "../src/live.js";import "../src/old.js";');
    git("add", "src", "tests");
    const run = () => spawnSync(process.execPath, [script], { cwd, env, encoding: "utf8" });
    const red = run();
    assert.equal(red.status, 1, red.stdout + red.stderr);
    assert.match(red.stdout, /src modules: 4; reachable: 3\b/);
    assert.match(red.stderr, /tests\/fixture\.ts → src\/old\.ts/);
    assert.doesNotMatch(red.stderr, /src\/live/);
    write("tests/fixture.ts", 'import "../src/live.js";');
    const green = run();
    assert.equal(green.status, 0, green.stderr);
    assert.match(green.stdout, /src modules: 4; reachable: 3\b/);
});
