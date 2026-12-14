import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("M10 packaged bookmark views recover each admitted excerpt and keep every previously visible target", () => {
    const old = JSON.parse(readFileSync("audit/pack-context.json", "utf8"));
    const data = JSON.parse(readFileSync("audit/pack-bookmarks.json", "utf8"));
    assert.equal(
        data.source,
        createHash("sha256")
            .update(readFileSync("audit/pack-bookmarks.mjs", "utf8").replaceAll("\r\n", "\n"))
            .digest("hex"),
    );
    assert.equal(data.sha256, old.sha256);
    assert.equal(data.rows.length, 128);
    let gains = 0;
    for (const [i, row] of data.rows.entries()) {
        const previous = old.rows[i];
        assert.equal(row.cap, previous.cap);
        assert.equal(row.id, previous.id);
        assert.equal(row.pack.digest, previous.prior);
        assert.equal(row.pack.kept, previous.kept);
        assert.equal(row.pack.tokens, previous.charge);
        if (row.pack.kept) assert.ok(row.packBookmarks.kept);
        if (row.packBookmarks.kept && !row.pack.kept) gains++;
        for (const sample of [row.pack, row.packBookmarks]) {
            assert.equal(sample.us.length, 6);
            assert.ok(sample.us.every((n: number) => Number.isSafeInteger(n) && n > 0));
            assert.ok(sample.calls > 0 && sample.calls <= 62);
            assert.ok(sample.tokens >= 0 && sample.tokens <= row.cap);
            if (sample.tokens === 0) {
                assert.equal(sample.digest, "BUDGET_EXCEEDED");
                assert.equal(sample.kept, false);
            } else {
                assert.match(sample.digest, /^[0-9a-f]{64}$/);
                assert.ok(sample.textBytes > 0 && sample.metadataBytes > 0);
            }
        }
        assert.equal(row.packBookmarks.verified, 6);
        assert.ok(row.packBookmarks.metadataBytes < (row.pack.metadataBytes || Infinity));
    }
    assert.ok(gains > 0);
});
