import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
test("M06 working repository tasks preserve every measured result across cold and warm runs", (t) => {
    const report = JSON.parse(readFileSync("audit/repository-search.json", "utf8"));
    assert.equal(
        report.source,
        createHash("sha256")
            .update(
                execFileSync("git", ["show", "a7c690f50:audit/repository-search.ts"], {
                    encoding: "utf8",
                    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
                }).replaceAll("\r\n", "\n"),
            )
            .digest("hex"),
    );
    assert.equal(report.pin, "550c407d8d1ecce9683c0e6421f59aa0282466f8");
    assert.equal(report.files + report.excluded, 399);
    assert.ok(report.entries > 0 && report.entries <= 10000);
    assert.equal(report.trials.length, 6);
    const targets = new Set<string>();
    for (const trial of report.trials) {
        assert.equal(trial.warm.length, 12);
        for (const [i, row] of trial.warm.entries()) {
            const query = report.trials[0].warm[i];
            assert.equal(row.digest, query.digest);
            assert.equal(row.rank, query.rank);
            assert.ok(row.rank === null || (row.rank >= 1 && row.rank <= 20));
            assert.equal(row.reads, row.hits);
            assert.equal(row.embeds, 1);
            targets.add(row.target);
        }
        const original = trial.warm[trial.cold.id];
        assert.equal(trial.cold.digest, original.digest);
    }
    assert.equal(targets.size, 6);
    // Pin the misses, too. A changed target list must not erase regressions.
    assert.deepEqual(
        report.trials[0].warm.map((row: { rank: number | null }) => row.rank),
        [2, 2, 2, 2, 4, 1, null, null, null, null, 5, null],
    );
    assert.equal(report.entries, 7499);
    assert.equal(report.excluded, 12);
    for (const key of ["cold", "warm"]) {
        const p = report[key];
        assert.ok(p.samples > 100 && p.samples === p.busy + p.idle);
        const trials = report.trials.flatMap((r: Record<string, unknown>) => r[key]);
        const wall = trials.map((s: { us: number }) => s.us).sort((a: number, b: number) => a - b);
        t.diagnostic(
            JSON.stringify({
                key,
                sample: p.busy,
                scan: p.project.find((r: { name: string }) => r.name === "scan")?.self,
                wall: [0.5, 0.95, 0.99].map((q) => wall[Math.ceil(wall.length * q) - 1]),
            }),
        );
    }
    t.diagnostic(JSON.stringify(report.trials[0].warm.map((row: { rank: number | null }) => row.rank)));
});
