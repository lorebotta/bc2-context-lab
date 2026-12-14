import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const pin = "935d3ae3255da49070e7916de7e779a2847b4fe7";
const fork = "b5dd9ffd367e39b33f86358288fab4dc0c9c43e6";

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

test("reviewed pin intervals cover the original sites modified in src through b5dd9ffd3", t => {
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
    assert.deepEqual([modified, added, total], [51, 52, 1051]);
    assert.deepEqual(gaps, {});
});
