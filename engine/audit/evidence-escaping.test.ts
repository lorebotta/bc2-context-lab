import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("M01 accounting for JSON string escaping keeps the four final payloads inside the net allowance", () => {
    const historical = JSON.parse(readFileSync("audit/evidence-budget.json", "utf8"));
    const data = JSON.parse(readFileSync("audit/evidence-escaping.json", "utf8"));
    const hash = createHash("sha256")
        .update(readFileSync("audit/evidence-escaping.mjs", "utf8").replaceAll("\r\n", "\n"))
        .digest("hex");
    assert.equal(hash, data.source);
    assert.equal(data.pairs.length, 16);
    for (const [i, { raw, embedded }] of data.pairs.entries()) {
        const baseline = historical.trials[i * 2 + 1];
        for (const key of [
            "baseHash",
            "finalHash",
            "accepted",
            "packed",
            "allowance",
            "wire",
            "scenario",
            "overhead",
            "final",
            "capacity",
            "recoveryEntries",
            "reads",
            "counts",
        ]) {
            assert.equal(raw[key], baseline[key], key);
        }
        for (const key of ["baseHash", "allowance", "wire", "scenario", "overhead", "capacity", "reads", "counts"])
            assert.equal(embedded[key], raw[key], key);
        for (const sample of [raw, embedded]) {
            assert.equal(sample.elapsedUs.length, 10);
            assert.ok(sample.elapsedUs.every((x: number) => Number.isSafeInteger(x) && x > 0));
            assert.ok(sample.localCounts <= 62);
        }
        assert.equal(embedded.recoveryEntries, 0);
        if (embedded.scenario === "exhausted") {
            assert.equal(embedded.accepted, false);
            assert.equal(embedded.final, null);
            assert.equal(embedded.localCounts, 0);
            continue;
        }
        assert.ok(embedded.accepted && embedded.hasNeedle);
        assert.equal(embedded.cost, embedded.final - embedded.base - (embedded.overhead - 64));
        assert.ok(embedded.cost <= embedded.allowance);
        assert.ok(embedded.final <= embedded.capacity - 64);
        assert.ok(embedded.shown >= "evidence".length);
        if (embedded.scenario === "roomy") assert.equal(raw.finalHash, embedded.finalHash);
        if (embedded.scenario === "escaping") {
            assert.equal(raw.accepted, false);
            assert.ok(raw.final > raw.capacity);
            assert.ok(embedded.shown < raw.shown);
        }
    }
});
