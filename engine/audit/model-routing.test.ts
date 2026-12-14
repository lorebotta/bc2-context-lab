import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("M18 packaged proposals respect exact table costs, pinned capabilities and window restrictions", (t) => {
    const report = JSON.parse(readFileSync("audit/model-routing.json", "utf8"));
    assert.equal(
        report.source,
        createHash("sha256")
            .update(readFileSync("audit/model-routing.mjs", "utf8").replaceAll("\r\n", "\n"))
            .digest("hex"),
    );
    assert.equal(report.blocks.length, 24);
    const deltas: number[] = [];
    const modes = ["fixed", "choice"] as const;
    const cost = { fixed: 0, choice: 0 },
        elapsed: { fixed: number[]; choice: number[] } = { fixed: [], choice: [] };
    let small = 0;
    for (const [i, pair] of report.blocks.entries()) {
        assert.equal(pair.first, modes[i % 2]);
        for (const mode of modes) {
            const row = pair[mode];
            assert.equal(row.decisions.length, 96);
            assert.ok(row.ns > 0 && row.cpuUs >= 0 && row.rss > 0);
            elapsed[mode].push(row.ns / 96000);
            for (const [j, decision] of row.decisions.entries()) {
                const n = 32 + 16 * j;
                const length = Buffer.byteLength(
                    JSON.stringify({ model: "large", input: "x".repeat(n), max_output_tokens: 64 }),
                );
                const choose = mode === "choice" && j % 3 !== 0 && length <= 1024 - 96;
                const expected = choose ? "small" : "large";
                if (choose) small++;
                const price = length * (choose ? 1 : 4) + 64 * (choose ? 2 : 8);
                assert.deepEqual(decision, [expected, price]);
                cost[mode] += price;
            }
        }
        deltas.push((pair.choice.ns - pair.fixed.ns) / 96000);
    }
    const avg = (a: number[]) => a.reduce((x, y) => x + y) / a.length;
    const q = (a: number[]) => {
        const s = [...a].sort((a, b) => a - b);
        return [0.5, 0.95, 0.99].map((p) => s[Math.ceil(s.length * p) - 1]);
    };
    let seed = 42;
    const sample = Array.from({ length: 10000 }, () =>
        avg(
            deltas.map(() => {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                return deltas[Math.floor((seed / 4294967296) * deltas.length)];
            }),
        ),
    ).sort((a, b) => a - b);
    t.diagnostic(
        JSON.stringify({
            small,
            cost,
            meanDeltaUs: avg(deltas),
            interval: [sample[249], sample[9749]],
            fixed: q(elapsed.fixed),
            choice: q(elapsed.choice),
        }),
    );
});
