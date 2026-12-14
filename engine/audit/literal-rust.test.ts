import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
test("M02 Rust pilot preserves every literal ID including duplicate occurrences, Unicode and no-match", (t) => {
    const report = JSON.parse(readFileSync("audit/literal-rust.json", "utf8"));
    for (const [path, digest] of Object.entries(report.checksums)) {
        assert.match(path, /^audit\/[\w./-]+$/);
        assert.ok(!path.includes(".."));
        assert.equal(
            createHash("sha256").update(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).digest("hex"),
            digest,
        );
    }
    assert.equal(report.cancelled, true);
    assert.deepEqual(
        report.runs.map((r: { n: number }) => r.n),
        [10000, 100000, 1000000],
    );
    for (const run of report.runs) {
        assert.equal(run.pairs.length, 6);
        for (const [i, pair] of run.pairs.entries()) {
            assert.equal(pair.first, i % 2 ? "rust" : "ts");
            assert.ok(pair.startupUs > 0);
            for (const phase of ["cold", "warm"])
                for (const mode of ["ts", "rust"]) {
                    const result = pair[mode][phase];
                    assert.deepEqual(result.ids, [
                        [],
                        [run.n - 1],
                        Array.from({ length: 50 }, (_, i) => i),
                        [],
                        [run.n - 1],
                        [],
                    ]);
                    assert.ok(result.us > 0);
                }
            assert.ok(pair.rust.cold.us >= pair.startupUs);
        }
        for (const mode of ["ts", "rust"]) {
            const q = (phase: string) => {
                const a = run.pairs
                    .map((p: Record<string, Record<string, { us: number }>>) => p[mode][phase].us)
                    .sort((a: number, b: number) => a - b);
                return [a[2], a[5]];
            };
            t.diagnostic(JSON.stringify({ n: run.n, mode, cold: q("cold"), warm: q("warm") }));
        }
    }
});
