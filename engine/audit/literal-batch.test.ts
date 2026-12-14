import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("M02 direct UTF-8 literal batches match SQLite and worker results on rare, absent and repeated substrings", (t) => {
    const report = JSON.parse(readFileSync("audit/literal-batch.json", "utf8"));
    for (const [path, digest] of Object.entries(report.checksums)) {
        assert.match(path, /^audit\/[a-z-]+\.ts$/);
        assert.equal(
            createHash("sha256").update(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).digest("hex"),
            digest,
        );
    }
    assert.deepEqual(
        report.runs.map((r: { n: number }) => r.n),
        [10000, 100000, 1000000],
    );
    for (const run of report.runs) {
        assert.equal(run.rounds.length, 6);
        for (const trial of run.rounds) {
            const expected = [[], [run.n - 1], Array.from({ length: 50 }, (_, i) => i), [], [run.n - 1], []];
            for (const mode of ["direct", "worker", "sql"]) {
                for (const phase of ["cold", "warm"]) {
                    const record = trial[mode][phase];
                    assert.deepEqual(record.ids, expected);
                    assert.ok(
                        record.us > 0 && record.cpuUs >= 0 && record.lagUs >= 0 && record.heap > 0 && record.rss > 0,
                    );
                }
            }
        }
        for (const mode of ["direct", "worker", "sql"]) {
            const q = (phase: string, key: string) => {
                const a = run.rounds
                    .map((pair: Record<string, Record<string, Record<string, number>>>) => pair[mode][phase][key])
                    .sort((a: number, b: number) => a - b);
                return [a[2], a[5]];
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
