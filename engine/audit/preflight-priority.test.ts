import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("M10 both arms serve each archive and preflight exactly once under a saturated shared pool", () => {
    const report = JSON.parse(readFileSync("audit/preflight-priority.json", "utf8"));
    const hash = createHash("sha256")
        .update(readFileSync("audit/preflight-priority.ts", "utf8").replaceAll("\r\n", "\n"))
        .digest("hex");
    assert.equal(report.source, hash);
    assert.equal(report.pairs.length, 12);
    for (const [i, pair] of report.pairs.entries()) {
        assert.equal(pair.first, i % 2 ? "priority" : "fifo");
        for (const arm of ["fifo", "priority"]) {
            const trial = pair[arm];
            assert.equal(trial.peak, 2);
            assert.equal(trial.atBarrier, 12);
            assert.equal(trial.verified, 12);
            assert.equal(trial.finished.length, 10);
            assert.equal(trial.advanced, arm === "priority" ? 4 : 0);
            assert.deepEqual(trial.residual, { jobs: 0, running: 0, tokens: 0, bytes: 0 });
            assert.deepEqual(trial.finished.map((x: { id: string }) => x.id).sort(), [
                "b0",
                "b1",
                "b2",
                "b3",
                "b4",
                "b5",
                "p0",
                "p1",
                "p2",
                "p3",
            ]);
            for (const job of trial.finished) {
                assert.match(job.digest, /^[0-9a-f]{64}$/);
                assert.ok(job.startUs >= 0 && job.endUs >= job.startUs && trial.totalUs >= job.endUs);
                assert.equal(job.digest, pair.fifo.finished.find((x: { id: string }) => x.id === job.id).digest);
            }
        }
        const heads = (arm: string) => pair[arm].finished.slice(0, 2).map((x: { id: string }) => x.id[0]);
        assert.deepEqual(heads("fifo"), ["b", "b"]);
        assert.deepEqual(heads("priority"), ["p", "p"]);
    }
});

test("M10 report paired wall times separately for preflight, archive and total service", (t) => {
    type Job = { id: string; startUs: number; endUs: number };
    type Trial = { totalUs: number; finished: Job[] };
    const { pairs }: { pairs: { fifo: Trial; priority: Trial }[] } = JSON.parse(
        readFileSync("audit/preflight-priority.json", "utf8"),
    );
    const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
    const quantile = (v: number[], p: number) => v.toSorted((a, b) => a - b)[Math.ceil(p * v.length) - 1];
    let seed = 37;
    const draw = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor((seed / 4294967296) * pairs.length);
    };
    for (const role of ["p", "b", "all"]) {
        for (const key of ["startUs", "endUs"] as const) {
            if (role === "all" && key === "startUs") continue;
            const values = (x: Trial) =>
                role === "all" ? [x.totalUs] : x.finished.filter((j) => j.id.startsWith(role)).map((j) => j[key]);
            const stats = (v: number[]) => [v.length, quantile(v, 0.5), quantile(v, 0.95)];
            const delta = pairs.map((pair) => mean(values(pair.priority)) - mean(values(pair.fifo)));
            const sample = Array.from({ length: 10000 }, () => mean(pairs.map(() => delta[draw()])));
            t.diagnostic(
                JSON.stringify({
                    role,
                    key,
                    fifo: stats(pairs.flatMap((p) => values(p.fifo))),
                    priority: stats(pairs.flatMap((p) => values(p.priority))),
                    pairedMean: Math.round(mean(delta)),
                    ci95: [0.025, 0.975].map((p) => Math.round(quantile(sample, p))),
                }),
            );
        }
    }
});
