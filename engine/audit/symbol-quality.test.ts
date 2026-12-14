import test from "node:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const sha = (path: string) =>
    createHash("sha256").update(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).digest("hex");
type Row = {
    id: number;
    rank: number | null;
    hits: number;
    digest: string;
    us: number;
    cpuUs: number;
    rss: number;
    status: string;
};

test("M14 and M02 compare 44 pinned queries on the same files without dropping misses or failures", (t) => {
    const report = JSON.parse(readFileSync("audit/symbol-quality.json", "utf8"));
    assert.equal(report.generator, sha("audit/symbol-quality.mjs"));
    assert.equal(report.manifest, sha("audit/symbol-tasks.json"));
    assert.equal(report.files, 49);
    assert.equal(report.trials.length, 6);
    const orders = new Set();
    const all = new Map<string, Row[]>();
    for (const trial of report.trials) {
        assert.deepEqual(Object.keys(trial.arms).sort(), ["adaptive", "find", "symbols"]);
        orders.add(Object.keys(trial.arms).join());
        for (const [arm, rows] of Object.entries(trial.arms) as [string, Row[]][]) {
            assert.deepEqual(
                rows.map((r) => r.id).sort((a, b) => a - b),
                Array.from({ length: 44 }, (_, i) => i),
            );
            for (const row of rows) {
                assert.ok(row.hits >= 0 && row.hits <= 20);
                assert.ok(row.rank === null || (row.id < 36 && row.rank >= 1 && row.rank <= row.hits));
                assert.ok(row.us >= 0 && row.cpuUs >= 0 && row.rss > 0);
                assert.equal(row.status, row.hits ? "ok" : "NO_MATCH");
                assert.match(row.digest, /^[0-9a-f]{64}$/);
                const old = all.get(arm)?.find((r) => r.id === row.id);
                if (old) assert.deepEqual([row.rank, row.hits, row.digest], [old.rank, old.hits, old.digest]);
            }
            if (!all.has(arm)) all.set(arm, rows);
        }
    }
    assert.equal(orders.size, 6);
    for (const [arm, rows] of all) {
        for (const [group, first, last] of [
            ["dev-name", 0, 6],
            ["dev-description", 6, 12],
            ["eval-name", 12, 24],
            ["eval-description", 24, 36],
            ["absent", 36, 44],
        ] as const) {
            const sample = rows.filter((r) => r.id >= first && r.id < last);
            const ranks = sample.map((r) => r.rank).filter((r) => r !== null);
            const returned = sample.reduce((s, r) => s + r.hits, 0);
            t.diagnostic(
                JSON.stringify({
                    arm,
                    group,
                    n: sample.length,
                    found: ranks.length,
                    returned,
                    abstain: sample.filter((r) => !r.hits).length,
                    mrr: ranks.reduce((s, r) => s + 1 / r, 0) / sample.length,
                    ndcg: ranks.reduce((s, r) => s + 1 / Math.log2(1 + r), 0) / sample.length,
                }),
            );
            if (group.endsWith("-name") && arm === "find") assert.equal(ranks.length, sample.length);
        }
    }
});

test("M14 comparative uncertainty uses distinct questions, latency separates fresh handles", (t) => {
    const report = JSON.parse(readFileSync("audit/symbol-quality.json", "utf8"));
    assert.equal(report.corpus, "b3636b4ee7e84a2e789ed2c69ebf45bb48be5f155d28ca475981be5e24251398");
    const trials = report.trials as { arms: Record<string, Row[]>; setup: Record<string, { us: number }> }[];
    const q = (values: number[]) => {
        values.sort((x, y) => x - y);
        return [0.5, 0.95, 0.99].map((p) => values[Math.ceil(p * values.length) - 1]);
    };
    for (const name of ["find", "symbols", "adaptive"]) {
        const fresh = trials.map((r) => r.arms[name][0]);
        const warm = trials.flatMap((r) => r.arms[name].slice(1));
        t.diagnostic(
            JSON.stringify({
                name,
                setup: q(trials.map((r) => r.setup[name].us)),
                first: q(fresh.map((r) => r.us)),
                warm: q(warm.map((r) => r.us)),
                cpu: q(warm.map((r) => r.cpuUs)),
                rss: q(warm.map((r) => r.rss)),
            }),
        );
    }
    const ranks = (arm: string) =>
        trials[0].arms[arm]
            .filter((r) => r.id >= 24 && r.id < 36)
            .sort((a, b) => a.id - b.id)
            .map((r) => r.rank);
    const s = ranks("symbols"),
        a = ranks("adaptive");
    assert.deepEqual(s, [1, null, null, 1, 1, null, 1, 1, 3, 1, 1, null]);
    assert.deepEqual(a, [null, null, null, 11, 6, 11, 3, 7, null, 1, 1, null]);
    let seed = 56014;
    const deltas = [];
    for (let b = 0; b < 10000; b++) {
        let sum = 0;
        for (let i = 0; i < 12; i++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            const j = Math.floor((seed / 4294967296) * 12);
            sum += Number(s[j] !== null) - Number(a[j] !== null);
        }
        deltas.push(sum / 12);
    }
    deltas.sort((a, b) => a - b);
    t.diagnostic(JSON.stringify({ delta95: [deltas[249], deltas[9749]] }));
});
