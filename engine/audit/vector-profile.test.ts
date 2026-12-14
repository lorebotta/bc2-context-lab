import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
test("M06 separates cold and warm work in the actual adaptive search, retaining every receipt and CPU sample", (t) => {
    const report = JSON.parse(readFileSync("audit/vector-profile.json", "utf8"));
    for (const [path, digest] of Object.entries(report.checksums)) {
        assert.match(path, /^(audit|src)\/[a-zA-Z0-9/-]+\.ts$/);
        const source = path.startsWith("src/")
            ? execFileSync("git", ["show", "6ecb392fb:" + path], {
                  encoding: "utf8",
                  env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
              })
            : readFileSync(path, "utf8");
        assert.equal(createHash("sha256").update(source.replaceAll("\r\n", "\n")).digest("hex"), digest);
    }
    assert.equal(report.rows.length, 5);
    assert.equal(report.dimension, 384);
    const all = new Set<string>();
    for (const [i, row] of report.rows.entries()) {
        assert.equal(row.entries, 9996 + i);
        assert.equal(row.warm.length, 64);
        for (const trial of [row.cold, ...row.warm]) {
            assert.ok(trial.us > 0 && trial.cpuUs >= 0 && trial.heap > 0 && trial.rss > 0 && trial.lagUs >= 0);
            assert.equal(trial.reads, 1);
            assert.equal(trial.embeds, 1);
            assert.match(trial.digest, /^[0-9a-f]{64}$/);
            assert.equal(trial.digest, row.cold.digest);
            all.add(trial.digest);
        }
    }
    assert.equal(all.size, 5);
    for (const key of ["cold", "warm"]) {
        const summary = report[key];
        assert.ok(summary.busy > 0 && summary.samples === summary.busy + summary.idle);
        assert.ok(summary.samples >= 100);
        const ranks = summary.project.find((r: { name: string }) => r.name === "vectorRanks");
        assert.ok(ranks && ranks.stack > 0 && ranks.stack <= summary.busy);
        const values = report.rows.flatMap((r: { cold: unknown; warm: unknown[] }) =>
            key === "cold" ? [r.cold] : r.warm,
        );
        const q = (field: string) =>
            [0.5, 0.95, 0.99].map(
                (p) =>
                    values.map((v: Record<string, number>) => v[field]).sort((a: number, b: number) => a - b)[
                        Math.ceil(p * values.length) - 1
                    ],
            );
        t.diagnostic(
            JSON.stringify({
                key,
                n: values.length,
                us: q("us"),
                lagUs: q("lagUs"),
                busy: summary.busy,
                vectorStack: ranks.stack,
                rss: q("rss"),
            }),
        );
    }
    assert.ok(report.cold.samples + report.warm.samples <= report.samples);
    assert.doesNotMatch(JSON.stringify(report), /Users|file:\/\/|PRIVATE/);
});
