import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validatePostbuild } from "./current-package.mjs";

for (const channel of ["dev", "main", "pr-127", "bad\nBC2_CHANNEL_CANARY"]) {
    const invalid = channel.startsWith("bad");
    test(`postbuild preserves the Pi shim and snapshot for ${invalid ? "a rejected channel" : channel}`, (t) => {
        const root = mkdtempSync(join(tmpdir(), "bc2-postbuild-"));
        t.after(() => rmSync(root, { recursive: true, force: true }));
        mkdirSync(join(root, "scripts"));
        mkdirSync(join(root, "src"));
        const script = "scripts/write-build-info.mjs";
        copyFileSync(script, join(root, script));
        const source = Buffer.from('{"version":1}\r\n');
        writeFileSync(join(root, "src/registry-snapshot.json"), source);
        const result = spawnSync(process.execPath, [script], {
            cwd: root,
            encoding: "utf8",
            windowsHide: true,
            timeout: 15000,
            env: {
                SystemRoot: process.env.SystemRoot,
                PATH: process.env.PATH,
                GIT_DIR: join(root, "absent"),
                BILI_DATA_CHANNEL: channel,
                BILI_BUILD_SOURCE: invalid ? "git:bad ref BC2_SOURCE_CANARY" : "git:pull/127/head",
            },
        });
        assert.equal(result.status, 0);
        const dist = join(root, "dist");
        const body = readFileSync(join(dist, "build-info.json"), "utf8");
        const stamp = JSON.parse(body);
        assert.equal(stamp.commit, "unknown");
        assert.equal(stamp.channel, invalid ? "dev" : channel);
        assert.deepEqual(stamp.source, invalid ? undefined : { kind: "git", ref: "pull/127/head" });
        validatePostbuild({
            stamp,
            shim: readFileSync(join(dist, "agent/billion-context.js"), "utf8"),
            snapshot: readFileSync(join(dist, "registry-snapshot.json")),
            source,
        });
        if (invalid) {
            assert.match(result.stderr, /ignoring invalid BILI_DATA_CHANNEL/);
            assert.match(result.stderr, /ignoring invalid BILI_BUILD_SOURCE/);
            assert.ok(![body, result.stdout, result.stderr].some((v) => v.includes("CANARY")), "rejected input leaked");
        } else assert.equal(result.stderr, "");
    });
}
