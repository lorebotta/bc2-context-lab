import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("M06 exact batch comparison preserves every rank and deterministic tie across TS, worker and SQL", (t) => {
    const report = JSON.parse(readFileSync("audit/score-batch.json", "utf8"));
    assert.equal(
        report.source,
        createHash("sha256")
            .update(readFileSync("audit/score-batch.ts", "utf8").replaceAll("\r\n", "\n"))
            .digest("hex"),
    );
    assert.equal(report.seed, 0xbc2026);
    assert.equal(report.dimension, 64);
    assert.deepEqual(
        report.runs.map((r: { n: number }) => r.n),
        [10000, 100000, 1000000],
    );
    for (const run of report.runs) {
        assert.equal(run.bytes, run.n * 256);
        assert.equal(run.rounds.length, 6);
        for (const [i, pair] of run.rounds.entries()) {
            assert.equal(pair.query, Math.floor((run.n * (i + 1)) / 7));
            for (const phase of ["cold", "warm"]) {
                const truth = pair.sql[phase].top;
                assert.equal(truth.length, 50);
                assert.deepEqual(truth[0], [pair.query, 1]);
                assert.equal(new Set(truth.map((entry: number[]) => entry[0])).size, 50);
                for (const [j, [id, score]] of truth.entries()) {
                    assert.ok(id >= 0 && id < run.n && score > 0 && score <= 1 && Number.isInteger(32 * score));
                    if (j) assert.ok(truth[j - 1][1] > score || (truth[j - 1][1] === score && truth[j - 1][0] < id));
                }
                for (const arm of ["direct", "worker", "sql"]) {
                    const trial = pair[arm][phase];
                    assert.deepEqual(trial.top, pair.sql.cold.top);
                    assert.ok(
                        trial.us > 0 &&
                            trial.cpuUs >= 0 &&
                            trial.rss > 0 &&
                            trial.heap > 0 &&
                            trial.lagUs >= 0 &&
                            trial.gcUs >= 0,
                    );
                }
            }
        }
        for (const mode of ["direct", "worker", "sql"]) {
            const q = (phase: string, k: string) => {
                const a = run.rounds
                    .map((pair: Record<string, Record<string, Record<string, number>>>) => pair[mode][phase][k])
                    .sort((a: number, b: number) => a - b);
                return [a[2], a[5], a[5]];
            };
            t.diagnostic(
                JSON.stringify({
                    n: run.n,
                    mode,
                    cold: q("cold", "us"),
                    warm: q("warm", "us"),
                    lag: q("warm", "lagUs"),
                }),
            );
        }
    }
});
