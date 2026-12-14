import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

const pin = "935d3ae3255da49070e7916de7e779a2847b4fe7";
function snapshot(path: string, lastChange: string) {
    const row = readFileSync("audit/ledger/src.jsonl", "utf8").trim().split("\n")
        .map((line) => JSON.parse(line)).find((r) => r.path === path);
    const git = (...args: string[]) => execFileSync("git", args, {
        env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
        maxBuffer: 2 * 1024 * 1024,
        timeout: 15000,
    });
    assert.equal(git("log", "-1", "--format=%H", pin, "--", path).toString().trim(), lastChange);
    for (const rev of [pin, lastChange])
        assert.equal(git("rev-parse", rev + ":" + path).toString().trim(), row.oid);
    const raw = git("cat-file", "blob", row.oid);
    assert.equal(raw.length, row.bytes);
    assert.equal(createHash("sha256").update(raw).digest("hex"), row.sha256);
    return { data: JSON.parse(raw.toString()), raw };
}

test("pinned models.dev catalog preserves unknown ceilings and zero-cost observations", () => {
    const { data, raw } = snapshot("src/registry-snapshot.json", "44f1bf55e7b8b6ca0d32c376bf77757d6b30a23a");
    assert.ok(raw.equals(Buffer.from(JSON.stringify(data) + "\n")));
    assert.equal(data.fetchedAt, "2026-09-26T13:43:04.017Z");
    const models: { limit: { context: number; output?: number } }[] = Object.values(data.models);
    assert.equal(models.length, data.count);
    assert.equal(models.length, 428);
    assert.equal(models.filter((m) => m.limit.context === 0).length, 7);
    assert.equal(models.filter((m) => m.limit.output === 0).length, 13);
    assert.equal(models.filter((m) => m.limit.output === undefined).length, 9);
    for (const { limit } of models)
        for (const value of [limit.context, limit.output ?? 0]) assert.ok(Number.isSafeInteger(value) && value >= 0);
    const costs: [string, { input: number; output: number }][] = Object.entries(data.costs);
    assert.equal(costs.length, 7126);
    assert.equal(costs.filter(([, cost]) => cost.output === 0).length, 53);
    for (const [key, cost] of costs) {
        assert.match(key, /^[^/]+\/.+/);
        assert.ok(Number.isFinite(cost.input) && cost.input > 0);
        assert.ok(Number.isFinite(cost.output) && cost.output >= 0);
    }
});

test("pinned Codex model table retains distinct context and max context windows", () => {
    const { data } = snapshot("src/codex-models-snapshot.json", "c6d1f2c88f7b8da40551d87581d979d6cf4f9417");
    assert.equal(data.fetchedAt, "2026-08-28T17:09:46Z");
    assert.equal(data.source, "openai/codex main (commit 868c9ed) — codex-rs/models-manager/models.json");
    assert.equal(data.models.length, data.count);
    assert.equal(data.count, 10);
    const slugs = new Set<string>();
    let distinct = 0;
    for (const { slug, contextWindow, maxContextWindow } of data.models) {
        assert.ok(typeof slug === "string" && slug && !slugs.has(slug));
        slugs.add(slug);
        assert.ok(Number.isSafeInteger(contextWindow) && contextWindow > 0);
        assert.ok(Number.isSafeInteger(maxContextWindow) && maxContextWindow >= contextWindow);
        if (contextWindow !== maxContextWindow) distinct++;
    }
    assert.equal(distinct, 6);
});
