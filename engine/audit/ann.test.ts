import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

type Sample = {
    summary: { family: string; matched: number; total: number } & Record<
        "exact" | "binary" | "coldExact" | "coldBinary",
        number[]
    >;
    cold: { exact: number[]; binary: number[] };
    queries: { oracle: number[]; approx: number[]; exactMs: number[]; binaryMs: number[] }[];
};
const report: {
    checksums: Record<string, string>;
    n: number;
    dimension: number;
    repeats: number;
    signatureBytes: number;
    samples: Sample[];
} = JSON.parse(readFileSync("audit/ann.json", "utf8"));
function times(xs: number[], count: number) {
    assert.equal(xs.length, count);
    assert.ok(xs.every((x) => Number.isFinite(x) && x > 0));
    const ordered = [...xs].sort((a, b) => a - b);
    return [50, 95, 99].map((p) => ordered[Math.ceil((count * p) / 100) - 1]);
}
test("binary vector recall uses the exact top twenty, all paired trials and both cold matrices", () => {
    assert.deepEqual([report.n, report.dimension, report.repeats], [10000, 384, 5]);
    assert.equal(report.signatureBytes, report.n * Math.ceil(report.dimension / 8));
    assert.equal(
        report.checksums["audit/ann.ts"],
        createHash("sha256").update(readFileSync("audit/ann.ts", "utf8").replaceAll("\r\n", "\n")).digest("hex"),
    );
    assert.deepEqual(
        report.samples.map((x) => x.summary.family),
        ["isotropic", "clustered", "skewed"],
    );
    for (const { queries, summary, cold } of report.samples) {
        assert.equal(queries.length, 32);
        let matched = 0;
        for (const row of queries) {
            for (const ids of [row.oracle, row.approx]) {
                assert.equal(ids.length, 20);
                assert.equal(new Set(ids).size, 20);
                assert.ok(ids.every((id) => Number.isInteger(id) && id >= 1 && id <= report.n));
            }
            matched += row.approx.filter((id) => row.oracle.includes(id)).length;
            times(row.exactMs, report.repeats);
            times(row.binaryMs, report.repeats);
        }
        assert.equal(summary.total, queries.length * 20);
        assert.equal(summary.matched, matched);
        assert.deepEqual(
            summary.exact,
            times(
                queries.flatMap((q) => q.exactMs),
                160,
            ),
        );
        assert.deepEqual(
            summary.binary,
            times(
                queries.flatMap((q) => q.binaryMs),
                160,
            ),
        );
        assert.deepEqual(summary.coldExact, times(cold.exact, 5));
        assert.deepEqual(summary.coldBinary, times(cold.binary, 5));
    }
});
