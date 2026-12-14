import test from "node:test";
import assert from "node:assert/strict";
import { fuseRanks, queryIntent } from "../src/bc2/retrieval/rank-fusion.js";

const columns = ["bm25", "semantic", "graph", "temporal", "ast", "exact"] as const;
const fixtures = [
    ["code", [30, 15, 20, 5, 20, 10], "renderCoreId()"],
    ["decision", [20, 20, 20, 30, 0, 10], "Quale decisione abbiamo preso?"],
    ["concept", [20, 45, 15, 5, 5, 10], "come viene verificata l'identità"],
    ["general", [30, 30, 10, 10, 10, 10], "SQLite WAL contention"],
] as const;
test("one-based weighted contributions, missing channels, ties and intent table in 09", () => {
    for (const [intent, weights, query] of fixtures) {
        assert.equal(queryIntent(query), intent);
        for (const [i, name] of columns.entries()) {
            const rows = fuseRanks(intent, { [name]: ["x", "y"] });
            if (!weights[i]) {
                assert.deepEqual(rows, []);
                continue;
            }
            assert.deepEqual(
                rows.map((x) => x.ref),
                ["x", "y"],
            );
            for (let rank = 1; rank <= 2; rank++)
                assert.ok(Math.abs(rows[rank - 1].score - weights[i] / 100 / (60 + rank)) < 1e-16);
        }
        const [only] = fuseRanks(intent, Object.fromEntries(columns.map((c) => [c, ["x"]])));
        assert.equal(only.score, 1 / 61);
    }
    assert.deepEqual(
        fuseRanks("general", { semantic: ["z", "a"], bm25: ["a", "z"] }).map((x) => x.ref),
        ["a", "z"],
    );
    assert.deepEqual(fuseRanks("code", { bm25: ["x", "x", "y"] }), fuseRanks("code", { bm25: ["x", "y"] }));
    assert.deepEqual(fuseRanks("code", {}), []);
});
test("channel horizon and unique pool are bounded, independent of input key order", () => {
    const all = columns.map((c) => [c, Array.from({ length: 80 }, (_, i) => c + i)] as const);
    const one = fuseRanks("concept", { bm25: all[0][1] });
    assert.equal(one.length, 50);
    assert.equal(one[49].ref, "bm2549");
    const forward = fuseRanks("concept", Object.fromEntries(all));
    assert.equal(forward.length, 100);
    assert.equal(new Set(forward.map((x) => x.ref)).size, 100);
    for (const c of columns) assert.ok(forward.some((x) => x.ref === c + "0"));
    assert.deepEqual(fuseRanks("concept", Object.fromEntries(all.reverse())), forward);
});
test("seeded comparison against naive independent sum on complete pools", () => {
    let seed = 42721;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    for (let round = 0; round < 300; round++) {
        const [intent, weights] = fixtures[round % 4];
        const lists = columns.map(() => Array.from({ length: next() % 51 }, () => String(next() % 70)));
        const uniq = lists.map((l) => [...new Set(l)]);
        const result = fuseRanks(intent, Object.fromEntries(columns.map((c, i) => [c, lists[i]])));
        const expected = new Map<string, number>();
        for (const ref of new Set(lists.flat())) {
            let score = 0;
            for (const [i, l] of uniq.entries()) {
                const rank = l.indexOf(ref) + 1;
                if (rank) score += weights[i] / 100 / (60 + rank);
            }
            if (score) expected.set(ref, score);
        }
        assert.equal(result.length, expected.size);
        for (const [i, row] of result.entries()) {
            assert.ok(Math.abs(row.score - expected.get(row.ref)!) < 1e-16);
            if (i)
                assert.ok(
                    result[i - 1].score > row.score ||
                        (result[i - 1].score === row.score && result[i - 1].ref < row.ref),
                );
            expected.delete(row.ref);
        }
    }
});
