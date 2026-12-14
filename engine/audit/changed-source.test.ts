import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const pin = "935d3ae3255da49070e7916de7e779a2847b4fe7";
const checkpoints = [
    { fork: "b5dd9ffd367e39b33f86358288fab4dc0c9c43e6", expected: [51, 52, 1051] },
    { fork: "d948b0ad3af02a4c6f23e06d6480b3867f8e8955", expected: [52, 52, 1075] },
    { fork: "54980417bfcc179908408ec8bc6aa662efa04d10", expected: [52, 52, 1077] },
    { fork: "eb42cc5ac12321fe0ff3b662acd5da436ef7121f", expected: [53, 52, 1096] },
    { fork: "0c2c005e58e101f573beb08914bfa55124c451fb", expected: [54, 52, 1108] },
    { fork: "8d62d7281cf6e2d107ce1de5f4e9529d9ccf2ad7", expected: [63, 52, 1273] },
    { fork: "d71fccb70d571e5790e36fa573d577cb0eb263ce", expected: [64, 52, 1302] },
    { fork: "0de2a67d1219a5d66eee79c8cb085afa4a7dd608", expected: [66, 52, 1312] },
    { fork: "8a242a3233a7bff3ff6a1a5fb9872abbc9a38136", expected: [66, 52, 1342] },
    { fork: "8ebd662e244c6e8805be030ebf1b083e6441604d", expected: [72, 52, 1382] },
    { fork: "716936c3d2c0ecdb6ab1611a5c8769aa52909cce", expected: [73, 52, 1430] },
    { fork: "1e6a57bafa72502bbe0d66594ca427a3058ea18b", expected: [73, 52, 1449] },
    { fork: "2d0270363741cdb3d7ae0147fa00d40ff694ccfe", expected: [73, 52, 1457] },
    { fork: "16f364b84e1a59cedd1f1adfd8fd6c716abb6fbe", expected: [73, 52, 1468] },
];

function originalLines(patch: string, lines: number) {
    const touched = new Set<number>();
    for (const match of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
        const start = Number(match[1]);
        const count = Number(match[2] ?? 1);
        assert.ok(start + count <= lines + 1 && (count === 0 || start > 0));
        if (!count) {
            if (start > 0) touched.add(start);
            if (start < lines) touched.add(start + 1);
        }
        for (let i = 0; i < count; i++) touched.add(start + i);
    }
    return [...touched].sort((a, b) => a - b);
}

test("pin-side changes include replaced lines and only existing neighbors of pure insertions", () => {
    const diff = "@@ -0,0 +1 @@\n@@ -3,2 +4 @@\n@@ -5,0 +6 @@\n@@ -8 +9,0 @@\n@@ -10,0 +11 @@";
    assert.deepEqual(originalLines(diff, 10), [1, 3, 4, 5, 6, 8, 10]);
    assert.deepEqual(originalLines("@@ -0,0 +1 @@", 0), []);
    assert.throws(() => originalLines("@@ -10,2 +1 @@", 10));
});

for (const { fork, expected } of checkpoints) test("reviewed pin intervals cover the original sites modified in src through " + fork.slice(0, 9), t => {
    const ledger = readFileSync("audit/ledger/src.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
    const files = new Map(ledger.map(row => [row.path, row]));
    const diff = execFileSync("git", ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
        "--diff-algorithm=myers", "--indent-heuristic", "--unified=0", pin, fork, "--", "src/"],
        { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
    const gaps: Record<string, number[]> = {};
    let modified = 0, added = 0, total = 0, missing = 0;
    for (const patch of diff.split(/^diff --git /m).slice(1)) {
        const path = patch.match(/^a\/(src\/\S+) b\/\1\r?$/m)?.[1];
        assert.ok(path);
        const file = files.get(path);
        if (!file) {
            assert.match(patch, /^new file mode /m);
            added++;
            continue;
        }
        const touched = originalLines(patch, file.lines);
        assert.ok(touched.length > 0, path);
        const gap = touched.filter(line => !file.reviewed.some(([a, b]: number[]) => a <= line && line <= b));
        if (gap.length) gaps[path] = gap;
        total += touched.length;
        missing += gap.length;
        modified++;
    }
    t.diagnostic(JSON.stringify({ modified, added, total, missing, filesWithGaps: Object.keys(gaps).length }));
    assert.deepEqual([modified, added, total], expected);
    assert.deepEqual(gaps, {});
});

test("Pi delegate isolation updates the local package and both lockfiles without changing the kernel", t => {
    const fork = "eb42cc5ac12321fe0ff3b662acd5da436ef7121f";
    const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
    const pkg = (ref: string, file: string) => JSON.parse(git("show", ref + ":" + file));
    const version = pkg(fork, "pi-subagents/package.json").version;
    assert.equal(version, "0.2.5");
    assert.notEqual(version, pkg(pin, "pi-subagents/package.json").version);
    const lock = pkg(fork, "pi-subagents/package-lock.json");
    assert.equal(lock.version, version);
    assert.equal(lock.packages[""].version, version);
    assert.equal(pkg(fork, "package-lock.json").packages["pi-subagents"].version, version);
    assert.equal(git("diff", "--name-only", pin, fork, "--", "kernel"), "");
    const path = "pi-subagents/src/index.ts";
    assert.equal(git("diff", "--name-only", pin, fork, "--", "pi-subagents/src"), path);
    const row = readFileSync("audit/ledger/pi-subagents.jsonl", "utf8").trim().split("\n")
        .map(line => JSON.parse(line)).find(item => item.path === path);
    assert.equal(row.oid, git("rev-parse", pin + ":" + path));
    const changed = originalLines(git("diff", "--diff-algorithm=myers", "--indent-heuristic", "-U0", pin, fork, "--", path), row.lines);
    assert.equal(changed.length, 14);
    assert.deepEqual(row.reviewed, [[1, row.lines]]);
    t.diagnostic(JSON.stringify({ version, path, originalSites: changed.length }));
});
