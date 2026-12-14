import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("M12 packaged comparison records occurrence coverage and separate representation costs", () => {
    const data = JSON.parse(readFileSync("audit/consolidation.json", "utf8"));
    assert.equal(
        data.source,
        createHash("sha256")
            .update(readFileSync("audit/consolidation.mjs", "utf8").replaceAll("\r\n", "\n"))
            .digest("hex"),
    );
    assert.equal(data.trials.length, 12);
    for (const trial of data.trials) {
        assert.ok(trial.bytes > 0 && trial.bytes <= 65536);
        assert.match(trial.hash, /^[a-f0-9]{64}$/);
        assert.equal(trial.times.length, 10);
        assert.ok(trial.times.every((ms: number) => Number.isFinite(ms) && ms > 0));
    }
    let i = 0;
    for (const characters of [8, 300])
        for (const copies of [2, 8, 20]) {
            const old = data.trials[i++],
                exact = data.trials[i++];
            assert.deepEqual(
                [old.mode, exact.mode, old.copies, exact.copies, old.characters, exact.characters],
                ["default", "exact", copies, copies, characters, characters],
            );
            assert.deepEqual([old.verified, exact.verified], [1, copies]);
            assert.ok(exact.bytes > old.bytes && exact.bytes < exact.expanded);
        }
});

test("M12 post-meter verification preserves the twelve packaged scenarios and all citations", (t) => {
    const before = JSON.parse(readFileSync("audit/consolidation.json", "utf8"));
    const after = JSON.parse(readFileSync("audit/pack-recheck.json", "utf8"));
    assert.equal(after.source, before.source);
    assert.equal(after.trials.length, 12);
    for (const [i, trial] of after.trials.entries()) {
        const { times, ...sample } = trial;
        const { times: previous, ...baseline } = before.trials[i];
        assert.deepEqual(sample, baseline);
        assert.equal(previous.length, times.length);
        assert.ok(times.every((ms: number) => Number.isFinite(ms) && ms > 0));
    }
    for (const mode of ["default", "exact"]) {
        const samples: number[] = after.trials.filter((x: { mode: string }) => x.mode === mode).flatMap(
            (x: { times: number[] }) => x.times,
        );
        samples.sort((a, b) => a - b);
        assert.equal(samples.length, 60);
        t.diagnostic(JSON.stringify({ mode, n: samples.length, p50ms: samples[29], p95ms: samples[56] }));
    }
});
