import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
test("M13 separate packaged runs preserve all outgoing bytes and exclude missing reports from cache ratios", () => {
    const data = JSON.parse(readFileSync("audit/provider-cache.json", "utf8"));
    assert.equal(
        data.source,
        createHash("sha256")
            .update(readFileSync("audit/provider-cache.mjs", "utf8").replaceAll("\r\n", "\n"))
            .digest("hex"),
    );
    assert.equal(data.arms.length, 2);
    const [baseline, enabled] = data.arms;
    assert.equal(baseline.metrics, undefined);
    assert.deepEqual(enabled.sent, baseline.sent);
    assert.equal(enabled.sent.length, 8);
    for (const [i, row] of enabled.sent.entries()) {
        assert.match(row.hash, /^[a-f0-9]{64}$/);
        assert.ok(row.bytes > 0);
        assert.equal(row.messages, 2 + 2 * i);
        assert.equal(row.historyAppend, i > 0);
        assert.equal(row.cached, [null, 0, 800, 400][i % 4]);
    }
    const s = enabled.metrics;
    assert.deepEqual([s.attempts, s.first, s.append, s.envelopeChanged, s.unsupported], [8, 1, 6, 1, 0]);
    assert.deepEqual(
        [s.receipts, s.inputTokens, s.readReports, s.inputWithReadReport, s.readHits, s.readTokens],
        [8, 8000, 6, 6000, 4, 2400],
    );
    assert.deepEqual([s.stableReadReports, s.stableReadHits, s.writeReports, s.writeTokens], [6, 4, 0, 0]);
    assert.equal(s.credentialChanged, 0);
    assert.deepEqual([s.firstTextSamples, s.firstTextMicros, s.firstTextMaxMicros], [0, 0, 0]);
    assert.equal(baseline.cost, undefined);
    // Only the six complete reports can be priced. The remaining two
    // have no cache-read field, so the fresh portion is unknown.
    assert.deepEqual(enabled.cost, {
        version: "probe",
        receipts: 6,
        inputTokens: 6000,
        outputTokens: 12,
        input: "0.0036",
        cacheRead: "0.00024",
        cacheWrite: "0",
        output: "0.000048",
        total: "0.003888",
    });
    assert.ok(Object.values(s).every((n) => Number.isSafeInteger(n) && Number(n) >= 0));
});
