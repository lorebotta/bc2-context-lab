import { execFileSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

type RecordRow = {
    id: number;
    trial: number;
    mode: string;
    gold: number | null;
    ids: number[];
    outcome: string;
    ms: number;
};
type Report = {
    checksums: Record<string, string>;
    entries: number;
    summary: Array<{ mode: string; recall20: number; found: number; abstained: number; p95: number }>;
    results: RecordRow[];
};
const report = (tag: string): Report => JSON.parse(readFileSync("audit/lexical-" + tag + ".json", "utf8"));

test("paired local lexical diagnostic retains all outcomes across SQL scan plans and accounts for misses", () => {
    const before = report("scan"),
        after = report("cohort");
    const observations = (r: Report) => r.results.map(({ ms, ...row }) => row);
    for (const r of [before, after, report("boundary"), report("unsplit")]) {
        assert.deepEqual(observations(r), observations(before));
        assert.equal(r.checksums["audit/lexical-cohort.ts"], before.checksums["audit/lexical-cohort.ts"]);
        assert.equal(r.entries, 10000);
        assert.equal(r.results.length, 260);
        assert.equal(new Set(r.results.map((row) => [row.mode, row.id, row.trial].join("-"))).size, 260);
        assert.deepEqual(
            r.summary.map((m) => m.mode),
            ["phrase", "adaptive"],
        );
        for (const m of r.summary) {
            const rows = r.results.filter((row) => row.mode === m.mode);
            assert.equal(rows.length, 130);
            const gold = rows.filter((row) => row.gold !== null);
            assert.equal(gold.length, 95);
            for (const row of rows) {
                assert.ok(row.ms > 0);
                assert.ok(row.ids.length <= 20);
                assert.equal(row.outcome, row.ids.length ? "OK" : "NO_MATCH");
            }
            const retrieved = gold.filter((row) => row.ids.includes(row.gold!)).length;
            assert.equal(m.found, retrieved);
            assert.equal(m.recall20, retrieved / 95);
            assert.equal(m.abstained, rows.filter((row) => row.gold === null && row.outcome === "NO_MATCH").length);
            assert.equal(m.p95, rows.map((row) => row.ms).sort((a, b) => a - b)[123]);
        }
    }
    const fixture = "audit/lexical-cohort.ts";
    const old = execFileSync("git", ["show", "ecae0a595bbda35bd68496c91db7c50e126c9ae6:" + fixture], {
        encoding: "utf8",
    }).replaceAll("\r\n", "\n");
    assert.equal(before.checksums[fixture], after.checksums[fixture]);
    assert.equal(after.checksums[fixture], createHash("sha256").update(old).digest("hex"));
    const now = readFileSync(fixture, "utf8").replaceAll("\r\n", "\n");
    assert.equal(now.split("const inputs =")[0], old.split("const inputs =")[0]);
    const control = report("control"),
        typos = report("typos");
    assert.deepEqual(observations(control), observations(before));
    assert.deepEqual(control.checksums, typos.checksums);
    assert.equal(control.checksums[fixture], createHash("sha256").update(now).digest("hex"));
    assert.deepEqual(
        observations(typos),
        observations(control).map((row) =>
            row.mode === "adaptive" && row.id === 18 ? { ...row, ids: [2], outcome: "OK" } : row,
        ),
    );
    assert.equal(typos.summary[1].found, 75);
    assert.equal(typos.summary[1].abstained, 35);
});
