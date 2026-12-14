import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

test("M10 packaged API keeps identical nodes and selector counts with durable admission and restart", () => {
    const data = JSON.parse(readFileSync("audit/summary-queue.json", "utf8"));
    assert.equal(
        data.source,
        createHash("sha256")
            .update(readFileSync("audit/summary-queue.mjs", "utf8").replaceAll("\r\n", "\n"))
            .digest("hex"),
    );
    assert.equal(data.rows.length, 45);
    const counts = new Map<string, number>();
    const ids = data.rows[0].ids;
    assert.equal(ids.length, 3);
    assert.equal(new Set(ids).size, 3);
    for (const id of ids) assert.match(id, /^[a-f0-9]{64}$/);
    for (const row of data.rows) {
        const key = [row.mode, row.lag, row.restart].join("/");
        counts.set(key, (counts.get(key) ?? 0) + 1);
        assert.equal(row.calls, 3);
        assert.equal(row.before, row.mode === "queued" ? 0 : 3);
        assert.ok(row.elapsed >= row.returned && row.returned > 0);
        assert.deepEqual(row.ids, ids);
    }
    assert.equal(counts.size, 5);
    assert.equal(counts.get("queued/0/true"), 5);
    for (const lag of [0, 15])
        for (const mode of ["direct", "queued"]) assert.equal(counts.get([mode, lag, false].join("/")), 10);
});
