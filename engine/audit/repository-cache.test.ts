import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("M02 paired package runs preserve all repository search receipts and ranks with bounded literal storage", (t) => {
    const old = JSON.parse(readFileSync("audit/repository-search.json", "utf8"));
    const report = JSON.parse(readFileSync("audit/repository-cache.json", "utf8"));
    assert.equal(
        report.source,
        createHash("sha256")
            .update(readFileSync("audit/repository-search.ts", "utf8").replaceAll("\r\n", "\n"))
            .digest("hex"),
    );
    assert.equal(report.corpus, old.corpus);
    assert.equal(report.pin, old.pin);
    assert.equal(report.trials.length, 12);
    const groups = [[], []] as number[][];
    for (let i = 0; i < 6; i++) {
        for (let j = 0; j < 2; j++) {
            const pair = report.trials[2 * i + j];
            const enabled = (i + j) % 2 === 1;
            assert.equal(pair.cached, enabled);
            if (enabled) {
                assert.equal(pair.stats.builds, 1);
                assert.equal(pair.stats.hits, 12);
                assert.equal(pair.stats.fallbacks, 0);
                assert.ok(pair.stats.bytes > 0 && pair.stats.bytes <= 16777216);
            } else assert.equal(pair.stats, undefined);
            assert.equal(pair.warm.length, 12);
            assert.equal(pair.cold.id, i);
            for (const [k, row] of [pair.cold, ...pair.warm].entries()) {
                const prior = k === 0 ? old.trials[i].cold : old.trials[i].warm[k - 1];
                for (const field of ["id", "digest", "rank", "hits", "reads", "target", "embeds"])
                    assert.equal(row[field], prior[field]);
            }
            groups[Number(enabled)].push([pair.cold, ...pair.warm].reduce((a, r) => a + r.us, 0));
        }
    }
    for (const on of [false, true]) {
        const rows = report.trials.filter((r: { cached: boolean }) => r.cached === on);
        const q = (key: string, field: string) => {
            const a = rows
                .flatMap((r: Record<string, unknown>) => r[key])
                .map((v: Record<string, number>) => v[field])
                .sort((a: number, b: number) => a - b);
            return [0.5, 0.95, 0.99].map((p) => a[Math.ceil(p * a.length) - 1]);
        };
        t.diagnostic(
            JSON.stringify({
                on,
                cold: q("cold", "us"),
                warm: q("warm", "us"),
                rss: q("warm", "rss"),
                bytes: rows[0].stats?.bytes,
                totals: groups[Number(on)],
            }),
        );
    }
    const deltas = groups[1].map((n, i) => n - groups[0][i]);
    const means: number[] = [];
    function walk(count: number, sum: number) {
        if (count === 0) means.push(sum / 6);
        else for (const delta of deltas) walk(count - 1, sum + delta);
    }
    walk(6, 0);
    means.sort((a, b) => a - b);
    const sum = (a: number[]) => a.reduce((x, y) => x + y);
    t.diagnostic(
        JSON.stringify({
            deltaUs: sum(deltas) / 6,
            reduction: 1 - sum(groups[1]) / sum(groups[0]),
            paired95: [means[1166], means[45489]],
        }),
    );
});
