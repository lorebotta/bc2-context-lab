import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as bc2 from "../src/index.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const cases = ["a", "b", "c", "d"].map(sha);
const common = { conditions: sha("pinned deployment, host, price sheet, budget and judge"), seed: 42 };
function sample() {
    const row = (
        i: number,
        outcome: "success" | "incorrect" | "timeout" | "overflow",
        wallUs: number,
        costMicroUsd: number | null,
    ) => ({ caseId: cases[i], outcome, wallUs, costMicroUsd });
    return {
        cases,
        baseline: {
            ...common,
            treatment: sha("old"),
            rows: [row(0, "success", 1, 1), row(1, "timeout", 99, 50), row(2, "incorrect", 20, 9)],
        },
        variant: {
            ...common,
            treatment: sha("new"),
            rows: [row(1, "success", 25, 12), row(0, "success", 25, 8), row(3, "overflow", 8, 5)],
        },
    };
}
test("M20 distinguishes planned, scored, failed and missing cases, charges failures and compares only matched runs", () => {
    const report = bc2.compareContextRuns(sample());
    const { baseline, variant, paired } = report;
    assert.deepEqual([baseline.planned, baseline.scored, baseline.failed, baseline.notRun], [4, 2, 1, 1]);
    assert.equal(baseline.failures.timeout, 1);
    assert.equal(variant.failures.overflow, 1);
    assert.equal(baseline.accuracy, 0.25);
    assert.equal(variant.accuracy, 0.5);
    assert.equal(baseline.costPerSuccessMicroUsd, 60);
    assert.equal(variant.costPerSuccessMicroUsd, 12.5);
    assert.deepEqual(baseline.wallUs, { p50: 20, p95: 99, p99: 99 });
    assert.equal(paired.n, 2);
    assert.equal(paired.accuracyDelta, 0.5);
    assert.equal(paired.wallReduction, 0.5);
    assert.equal(paired.costPerSuccessReduction, 1 - 10 / 51);
    assert.equal(paired.complete, false);
    assert.deepEqual(paired.accuracyDelta95, [0, 1]);
    assert.deepEqual(paired.wallDeltaUs95, [-74, 24]);
    const other = sample();
    other.variant.rows.reverse();
    assert.deepEqual(bc2.compareContextRuns(other), report);
});
test("M20 never invents success, cost or latency for empty arms, missing prices or zero denominators", () => {
    const input = sample();
    input.baseline.rows[0].costMicroUsd = null;
    const unpriced = bc2.compareContextRuns(input);
    assert.equal(unpriced.baseline.totalMicroUsd, null);
    assert.equal(unpriced.baseline.costPerSuccessMicroUsd, null);
    assert.equal(unpriced.paired.costPerSuccessReduction, null);
    input.baseline.rows[0].outcome = "timeout";
    input.baseline.rows[0].costMicroUsd = 0;
    input.variant.rows = [];
    const report = bc2.compareContextRuns(input);
    assert.equal(report.baseline.totalMicroUsd, 59);
    assert.equal(report.baseline.costPerSuccessMicroUsd, null);
    assert.equal(report.variant.accuracy, null);
    assert.equal(report.variant.wallUs, null);
    assert.equal(report.variant.totalMicroUsd, null);
    assert.equal(report.variant.notRun, 4);
    assert.equal(report.paired.n, 0);
    for (const k of [
        "accuracyDelta",
        "wallReduction",
        "accuracyDelta95",
        "wallDeltaUs95",
        "costPerSuccessReduction",
    ] as const)
        assert.equal(report.paired[k], null);
});
test("M20 rejects incomparable arms, oversized, malformed or duplicate cases without leaking supplied data", () => {
    type Input = ReturnType<typeof sample>;
    for (const mutate of [
        (s: Input) => (s.variant.conditions = sha("changed")),
        (s: Input) => s.variant.seed++,
        (s: Input) => (s.variant.treatment = s.baseline.treatment),
        (s: Input) => (s.cases = Array(4097).fill(cases[0])),
        (s: Input) => (s.cases = [...s.cases, cases[1]]),
        (s: Input) => (s.cases = []),
        (s: Input) => s.variant.rows.push(s.variant.rows[0]),
        (s: Input) => (s.variant.rows[1].caseId = sha("missing")),
        (s: Input) => (s.variant.rows[0].costMicroUsd = -1),
        (s: Input) => (s.variant.rows[0].wallUs = NaN),
        (s: Input) => (s.variant.rows[0].costMicroUsd = Number.MAX_SAFE_INTEGER),
        (s: Input) => Object.assign(s.variant.rows[0], { outcome: "PRIVATE" }),
        (s: Input) => Object.assign(s.variant.rows[0], { prompt: "PRIVATE" }),
    ]) {
        const s = sample();
        mutate(s);
        assert.throws(() => bc2.compareContextRuns(s), { message: "INVALID_COMPARISON" });
    }
});
test("M20 replays the archived bookmark ablation per budget without pooling dependent repetitions", (t) => {
    const raw = readFileSync("audit/pack-bookmarks.json", "utf8");
    type Output = { kept: boolean; us: number[] };
    const data = JSON.parse(raw) as { rows: { cap: number; id: number; pack: Output; packBookmarks: Output }[] };
    for (const [i, cap] of [256, 320, 512, 1024].entries()) {
        const rows = data.rows.filter((row) => row.cap === cap);
        const ids = rows.map((row) => sha(cap + "-" + row.id));
        const arm = (key: "pack" | "packBookmarks") => ({
            conditions: sha(raw),
            seed: 42,
            treatment: sha(key),
            rows: rows.map((row, j) => ({
                caseId: ids[j],
                outcome: row[key].kept ? ("success" as const) : ("incorrect" as const),
                wallUs: row[key].us.reduce((a, b) => a + b),
                costMicroUsd: 0,
            })),
        });
        const report = bc2.compareContextRuns({ cases: ids, baseline: arm("pack"), variant: arm("packBookmarks") });
        assert.equal(report.paired.complete, true);
        assert.equal(report.paired.n, 32);
        assert.equal(report.paired.costPerSuccessReduction, null);
        assert.equal(report.paired.accuracyDelta, [12, 3, 0, 0][i] / 32);
        t.diagnostic(JSON.stringify({ cap, ...report.paired }));
    }
});

test("M20 does not treat an unpaired success as evidence of improvement or one pair as a distribution", () => {
    const s = sample();
    s.baseline.rows = s.baseline.rows.slice(0, 1);
    const report = bc2.compareContextRuns(s);
    assert.equal(report.paired.n, 1);
    assert.equal(report.paired.accuracyDelta, 0);
    assert.equal(report.paired.accuracyDelta95, null);
    assert.equal(report.paired.wallDeltaUs95, null);
    assert.equal(report.paired.costPerSuccessReduction, -7);
    s.variant.rows.splice(1, 1);
    const disjoint = bc2.compareContextRuns(s);
    assert.equal(disjoint.paired.n, 0);
    assert.equal(disjoint.paired.accuracyDelta, null);
    assert.equal(disjoint.paired.costPerSuccessReduction, null);
});
test("M20 maximum manifest consumes one row per case and never returns identifiers", (t) => {
    const s = sample();
    s.cases = Array.from({ length: 4096 }, (_, i) => sha("case-" + i));
    s.baseline.rows = s.cases.map((caseId) => ({ caseId, outcome: "incorrect", wallUs: 11, costMicroUsd: 2 }));
    s.variant.rows = s.cases.map((caseId) => ({ caseId, outcome: "success", wallUs: 9, costMicroUsd: 1 }));
    const start = performance.now();
    const report = bc2.compareContextRuns(s);
    t.diagnostic("4096 cases in " + (performance.now() - start).toFixed(2) + " ms");
    assert.equal(report.paired.complete, true);
    assert.deepEqual(report.paired.accuracyDelta95, [1, 1]);
    assert.deepEqual(report.paired.wallDeltaUs95, [-2, -2]);
    assert.equal(report.paired.costPerSuccessReduction, null);
    assert.equal(report.variant.costPerSuccessMicroUsd, 1);
    assert.doesNotMatch(JSON.stringify(report), /[0-9a-f]{64}/);
});
