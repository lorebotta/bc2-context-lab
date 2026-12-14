import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("M10 packaged reuse preserves the full T2 view and every cited byte across unrelated appends", (t) => {
    const report = JSON.parse(readFileSync("audit/summary-reuse.json", "utf8"));
    assert.equal(
        report.source,
        createHash("sha256")
            .update(readFileSync("audit/summary-reuse.mjs", "utf8").replaceAll("\r\n", "\n"))
            .digest("hex"),
    );
    assert.equal(report.pairs.length, 12);
    const deltas: number[] = [];
    for (const [i, pair] of report.pairs.entries()) {
        assert.equal(pair.first, i % 2 ? "reuse" : "fresh");
        const sums: number[] = [];
        for (const mode of ["fresh", "reuse"]) {
            const rows = pair[mode];
            assert.equal(rows.length, 3);
            let elapsed = 0;
            for (const [turn, row] of rows.entries()) {
                assert.equal(row.revision, 4 + turn);
                assert.equal(row.verified, 4);
                assert.deepEqual(row.ids, report.pairs[0].fresh[0].ids);
                assert.equal(row.ids.length, 3);
                assert.equal(row.viewHash, report.pairs[0].fresh[turn].viewHash);
                assert.equal(row.shown, 4);
                assert.ok(row.price < row.compared && row.price <= 4096);
                assert.equal(row.calls, mode === "fresh" || turn === 0 ? 3 : 0);
                assert.equal(row.selectedBytes, row.calls ? pair.fresh[turn].selectedBytes : 0);
                assert.ok(row.us > 0 && row.rss > 0 && row.cpuUs >= 0 && row.reads >= 4);
                elapsed += row.us;
            }
            sums.push(elapsed);
        }
        deltas.push(sums[1] - sums[0]);
    }
    const mean = (values: number[]) => values.reduce((a, b) => a + b) / values.length;
    let seed = 42;
    const sample = Array.from({ length: 10000 }, () =>
        mean(
            deltas.map(() => {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                return deltas[Math.floor((seed / 4294967296) * deltas.length)];
            }),
        ),
    ).sort((a, b) => a - b);
    t.diagnostic(
        JSON.stringify({ deltaUs: Math.round(mean(deltas)), p95interval: [sample[249], sample[9749]].map(Math.round) }),
    );
});
