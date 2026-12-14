import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("M13 memoization preserves verified result hashes and source reads under repeated and distinct loads", () => {
    const data = JSON.parse(readFileSync("audit/embedding-cache.json", "utf8"));
    assert.equal(
        data.source,
        createHash("sha256")
            .update(readFileSync("audit/embedding-cache.mjs", "utf8").replaceAll("\r\n", "\n"))
            .digest("hex"),
    );
    assert.equal(data.trials.length, 40);
    const hashes = new Map<boolean, string>();
    const groups = new Map<string, number>();
    for (const t of data.trials) {
        const key = [t.enabled, t.unique, t.lag].join("/");
        groups.set(key, (groups.get(key) ?? 0) + 1);
        if (!hashes.has(t.unique)) hashes.set(t.unique, t.hash);
        assert.equal(t.hash, hashes.get(t.unique));
        assert.match(t.hash, /^[a-f0-9]{64}$/);
        assert.ok(t.ingestMs > 0 && t.searchMs > 0);
        assert.equal(t.reads, 3 * 32 + 4 * 64);
        assert.equal(t.documentCalls, t.enabled && !t.unique ? 8 : 32);
        assert.equal(t.queryCalls, t.enabled && !t.unique ? 8 : 64);
        if (t.enabled) {
            assert.equal(t.stats.hits, t.unique ? 0 : 80);
            assert.equal(t.stats.misses, t.unique ? 96 : 16);
            assert.equal(t.stats.bytes, 320 * t.stats.entries);
            assert.ok(t.stats.bytes <= 65536);
        } else assert.equal(t.stats, undefined);
    }
    assert.equal(hashes.size, 2);
    assert.equal(groups.size, 8);
    for (const count of groups.values()) assert.equal(count, 5);
});
