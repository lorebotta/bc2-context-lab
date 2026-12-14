import { createHash } from "node:crypto";
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";

test("egress timings cover all steady turns and reproduce the recorded gate outcome", () => {
    const baseline = JSON.parse(readFileSync("tests/e2e/bench/egress-bench.baseline.json", "utf8"));
    const report = JSON.parse(readFileSync("audit/egress-performance.json", "utf8"));
    const median = (data: number[]) => [...data].sort((a, b) => a - b)[Math.floor(data.length / 2)];
    for (const trial of report.trials) {
        const { runs, turns, margin } = baseline.scale;
        assert.equal(trial.series.length, runs);
        const mid: number[] = [],
            peak: number[] = [];
        for (const [i, row] of trial.series.entries()) {
            assert.equal(row.run, i + 1);
            assert.ok(row.folds > 0);
            const ms: number[] = row.ms;
            assert.equal(ms.length, Math.floor(turns / 2));
            assert.ok(ms.every((value) => Number.isFinite(value) && value > 0));
            const ordered = [...ms].sort((a, b) => a - b);
            assert.equal(row.p95, ordered[Math.ceil(0.95 * ordered.length) - 1]);
            assert.equal(row.p99, ordered[Math.ceil(0.99 * ordered.length) - 1]);
            mid.push(median(ms));
            peak.push(Math.max(...ms));
        }
        assert.equal(trial.p50, median(mid));
        assert.equal(trial.max, median(peak));
        assert.equal(trial.passed, trial.p50 <= margin * baseline.p50_ms && trial.max <= margin * baseline.max_ms);
    }
    assert.ok(report.trials.length > 0);
});

test("replay measurements match independently constructed rows at every length", () => {
    const report = JSON.parse(readFileSync("audit/egress-replay-cost.json", "utf8"));
    assert.notEqual(report.before.source, report.after.source);
    assert.equal(report.before.node, report.after.node);
    assert.equal(report.before.os, report.after.os);
    assert.equal(report.before.arch, report.after.arch);
    for (const arm of [report.before, report.experimentalAllWindows, report.after]) {
        assert.match(arm.source, /^[a-f0-9]{64}$/);
        assert.deepEqual(arm.results.map((r: { count: number }) => r.count), [1000, 5000, 10000]);
        for (const row of arm.results) {
            assert.equal(row.warmMs.length, 7);
            assert.ok([row.firstMs, ...row.warmMs].every((n) => Number.isFinite(n) && n > 0));
            assert.equal([...row.warmMs].sort((a, b) => a - b)[3], row.medianMs);
            const expected = Array.from({ length: row.count }, (_, i) => ({
                rid: i + 1,
                msgid: "row" + i,
                tokens: 10,
                type: "text",
                bytes: "text" + i,
            }));
            assert.equal(row.digest, createHash("sha256").update(JSON.stringify(expected)).digest("hex"));
        }
    }
});

for (const variant of ["cost", "presence", "named", "tuples"]) test("SQLite profile checks each query at fixed width · " + variant, () => {
    const report = JSON.parse(readFileSync(`audit/egress-read-${variant}.json`, "utf8"));
    assert.equal(report.width, 2000);
    assert.deepEqual(report.results.map((r: { operations: number }) => r.operations), [2000, 10004, 20009, 30014]);
    const columns = ["view", "insertion", "producer", "counts", "total"];
    for (const { p50, samples } of report.results) {
        assert.equal(samples.length, 30);
        for (const s of samples) {
            assert.deepEqual(Object.keys(s).sort(), [...columns].sort());
            assert.ok(columns.every((k) => Number.isFinite(s[k]) && s[k] >= 0));
            assert.ok(s.total >= s.view + s.insertion + s.producer + s.counts);
        }
        for (const k of columns)
            assert.equal(p50[k], samples.map((s: Record<string, number>) => s[k]).sort((a: number, b: number) => a - b)[15]);
    }
});
