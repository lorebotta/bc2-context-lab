import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import test from "node:test";

type Row = { arm: number; trial: number; id: number; ids: number[]; outcome: string; us: number };

test("keyword comparison retains both arms, every scheduled case and the historical lexical outcomes", () => {
    const report = JSON.parse(readFileSync("audit/proximity-cohort.json", "utf8"));
    const base = JSON.parse(readFileSync("audit/lexical-typos.json", "utf8"));
    const { environment: env, raw } = report as { environment: { entries: number; checksums: Record<string, string> }; raw: Row[] };
    assert.equal(env.entries, 10000);
    for (const path of ["audit/lexical-cohort.ts", "audit/proximity-cohort.ts"]) {
        const bytes = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
        assert.equal(createHash("sha256").update(bytes).digest("hex"), env.checksums[path]);
    }
    const byCase = new Map(raw.map(r => [[r.arm, r.trial, r.id].join("/"), r]));
    assert.equal(raw.length, 400);
    assert.equal(byCase.size, raw.length);
    for (const arm of [0, 1]) for (let trial = 0; trial < 5; trial++) {
        for (let id = 0; id < 40; id++) {
            const row = byCase.get([arm, trial, id].join("/"));
            assert.ok(row && Number.isSafeInteger(row.us) && row.us > 0);
            assert.equal(row.outcome, row.ids.length ? "OK" : "NO_MATCH");
            if (id < 26) {
                const expected = base.results.find((r: Row & { mode: string }) =>
                    r.mode === "adaptive" && r.trial === trial && r.id === id);
                assert.deepEqual(row.ids, expected.ids);
                assert.equal(row.outcome, expected.outcome);
            } else if (id < 33) {
                assert.deepEqual(row.ids, arm ? [[1,1,2,3,4,11,12][id - 26]] : []);
            } else {
                // Both arms return a legacy substring hit for "user auth".
                assert.deepEqual(row.ids, id === 38 ? [4] : []);
            }
        }
    }
    for (const [section, start, end] of [["historical", 0, 26], ["extension", 26, 40]] as const) {
        const { comparison, details } = report[section];
        assert.equal(comparison.paired.n, end - start);
        assert.equal(comparison.paired.complete, true);
        for (const [arm, stats] of details.entries()) {
            const times = raw.filter(r => r.arm === arm && r.id >= start && r.id < end).map(r => r.us).sort((a,b) => a-b);
            assert.equal(stats.p95Us, times[Math.ceil(.95 * times.length) - 1]);
            assert.equal(stats.found, start === 0 ? 15 : arm * 7);
            assert.equal(stats.abstained, start === 0 ? 7 : 6);
            const summary = arm ? comparison.variant : comparison.baseline;
            assert.equal(summary.success, stats.found + stats.abstained);
            assert.equal(summary.totalWallUs, times.reduce((a,b) => a + b, 0));
        }
    }
});
