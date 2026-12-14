import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

// SHA-256 over the two ordered hexadecimal body digests. Pinned independently
// of the measurement script so a fresh run cannot bless changed wire bytes.
const golden = {
    "proxy/openai": "d8174f4086be77fa3e81fe4ac0d5c243d1e2dff9783e7caeaa7af274e7e3d80d",
    "proxy/responses": "edfec6591c5ac36d90569c7da03406ac20c1ae200725b3bf450b00329a63d77b",
    "proxy/anthropic": "77c233db54204e11a8c91b0a041b732a67f33461eb5cabe5d782df13f6ab889e",
    "proxy/google": "02f17974e65e692eb36c2ae8272b5fa1d4e6254b7e13659b12f790c89cd19b5e",
    "plugin/openai": "6d6f8849a47c46ab6183ad13aba763d81fd69e9ecd95e90ea35a6211d27f0adc",
    "plugin/responses": "e66e44614b801a9916ac2c01c51c75b455c60d259bb98874300afcffe69d6f69",
    "plugin/anthropic": "8a440ac8f9fc31aef08d6ca4c7b8f07d5acdcb68a70e5efa65c381e4942e1a70",
    "plugin/google": "d6ce245504d77a998900232aca745a216bb93aa504eef5c3e05b000cf2782d85",
};

test("M13 compiled proxy and plugin preserve four serialized prefixes and match paired receipt totals", (t) => {
    const data = JSON.parse(readFileSync("audit/stream-prefix.json", "utf8"));
    const hash = createHash("sha256")
        .update(readFileSync("audit/stream-prefix.mjs", "utf8").replaceAll("\r\n", "\n"))
        .digest("hex");
    assert.equal(data.source, hash);
    assert.deepEqual(data.lanes, Object.keys(golden));
    assert.deepEqual(data.columns, ["wallUs", "answerSeenUs", "cpuUs", "rssBytes"]);
    assert.deepEqual(data.prices, { version: "probe", input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 4 });
    assert.equal(data.pairs.length, 6);
    for (const [index, pair] of data.pairs.entries()) {
        assert.equal(pair.first, index % 2 === 0 ? "off" : "on");
        assert.deepEqual(pair.off.sent, pair.on.sent);
        assert.equal(pair.off.metrics, undefined);
        assert.equal(pair.off.cost, undefined);
        for (const arm of [pair.off, pair.on]) {
            assert.equal(arm.sent.length, 16);
            assert.equal(arm.times.length, 16);
            for (const [i, expected] of Object.values(golden).entries()) {
                const digest = createHash("sha256")
                    .update(arm.sent[2 * i].hash + arm.sent[2 * i + 1].hash)
                    .digest("hex");
                assert.equal(digest, expected, data.lanes[i]);
            }
            for (const [i, row] of arm.sent.entries()) {
                assert.equal(row.lane, data.lanes[Math.floor(i / 2)]);
                assert.equal(row.append, i % 2 === 1);
                assert.match(row.hash, /^[a-f0-9]{64}$/);
                assert.ok(row.bytes > 0);
                assert.equal(arm.times[i].length, 4);
                assert.ok(arm.times[i].every((v: number) => Number.isSafeInteger(v) && v >= 0));
                assert.ok(arm.times[i][0] >= arm.times[i][1] && arm.times[i][1] > 0);
            }
        }
        const s = pair.on.metrics;
        assert.deepEqual([s.attempts, s.receipts, s.first, s.append, s.firstTextSamples], [16, 16, 8, 8, 16]);
        assert.deepEqual([s.readReports, s.readHits, s.stableReadHits], [16, 8, 8]);
        assert.deepEqual([s.inputTokens, s.readTokens, s.writeTokens], [128000, 40000, 0]);
        assert.equal(pair.on.cost.receipts, 16);
        assert.equal(pair.on.cost.inputTokens, 128000);
        assert.equal(pair.on.cost.outputTokens, 32);
        assert.equal(pair.on.cost.total, "0.092128");
    }
    const pairs: Record<"on" | "off", { times: number[][] }>[] = data.pairs;
    const quantile = (sorted: number[], p: number) => sorted[Math.ceil(sorted.length * p) - 1];
    for (const arm of ["off", "on"] as const) {
        for (const turn of [0, 1]) {
            const rows = pairs.flatMap((pair) => pair[arm].times.filter((_, i) => i % 2 === turn));
            const quantiles = data.columns.map((_: string, i: number) => {
                const values = rows.map((row) => row[i]).sort((a, b) => a - b);
                return [0.5, 0.95, 0.99].map((p) => quantile(values, p));
            });
            t.diagnostic(JSON.stringify({ arm, turn, n: rows.length, columns: data.columns, p50_p95_p99: quantiles }));
        }
    }

    // Enumerate the paired bootstrap over process pairs, keeping all
    // requests from each process together, including startup outliers.
    const total = (rows: number[][]) => rows.reduce((sum, row) => sum + row[0], 0);
    const deltas = pairs.map((pair) => total(pair.on.times) - total(pair.off.times));
    let sums = [0];
    for (let i = 0; i < 6; i++) sums = sums.flatMap((sum) => deltas.map((delta) => sum + delta));
    const means = sums.map((sum) => sum / 96).sort((a, b) => a - b);
    assert.equal(means.length, 46656);
    t.diagnostic(
        JSON.stringify({
            wallDeltaUs: deltas.reduce((a, b) => a + b, 0) / 96,
            paired95: [quantile(means, 0.025), quantile(means, 0.975)],
        }),
    );
});
