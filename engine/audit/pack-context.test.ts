import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
type Row = {
    id: number;
    offset: number;
    cap: number;
    charge: number;
    kept: boolean;
    prior: string;
    ms: number[];
    calls: number;
};
type Report = {
    node: string;
    cpu: string;
    checksums: Record<string, string>;
    sha256: string;
    summary: { cap: number; n: number; kept: number; admitted: number; maxCalls: number; p95: number }[];
    rows: Row[];
};
const read = (tag: string): Report => JSON.parse(readFileSync("audit/pack-" + tag + ".json", "utf8"));
test("supporting text diagnostics preserve all budgets and account for failures and repetitions", () => {
    const a = read("baseline"),
        b = read("context");
    for (const key of ["node", "cpu", "sha256"] as const) assert.equal(a[key], b[key]);
    const path = "audit/pack-context.ts";
    const hash = createHash("sha256").update(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).digest("hex");
    for (const report of [a, b]) {
        assert.equal(report.checksums[path], hash);
        assert.deepEqual(
            report.summary.map((x) => x.cap),
            [256, 320, 512, 1024],
        );
        assert.equal(report.rows.length, 128);
        for (const s of report.summary) {
            const rows = report.rows.filter((x) => x.cap === s.cap);
            assert.equal(s.n, 32);
            assert.deepEqual(
                rows.map((x) => x.id),
                Array.from({ length: 32 }, (_, i) => i),
            );
            assert.equal(s.kept, rows.filter((x) => x.kept).length);
            assert.equal(s.admitted, rows.filter((x) => x.charge > 0).length);
            assert.equal(s.maxCalls, Math.max(...rows.map((x) => x.calls)));
            for (const row of rows) {
                assert.equal(row.offset, [0, 24, 96, 256][row.id % 4]);
                assert.ok(row.calls > 0 && row.calls <= 62);
                assert.ok(Number.isInteger(row.charge) && row.charge >= 0 && row.charge <= row.cap);
                if (row.charge === 0) {
                    assert.equal(row.kept, false);
                    assert.equal(row.prior, "BUDGET_EXCEEDED");
                } else assert.match(row.prior, /^[a-f0-9]{64}$/);
                assert.equal(row.ms.length, 5);
                assert.ok(row.ms.every((t) => t > 0 && Number.isFinite(t)));
            }
            const sorted = rows.flatMap((row) => row.ms).sort((a, b) => a - b);
            assert.equal(s.p95, sorted[Math.ceil(0.95 * sorted.length) - 1]);
        }
    }
    for (const [i, row] of a.rows.entries()) if (row.kept) assert.equal(b.rows[i].kept, true);
    assert.ok(b.summary.some((row, i) => row.kept > a.summary[i].kept));
});
