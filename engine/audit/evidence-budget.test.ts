import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("M01 packaged adaptive evidence respects four wire reservations, with an escaping counterexample", () => {
    const data = JSON.parse(readFileSync("audit/evidence-budget.json", "utf8"));
    assert.equal(
        data.source,
        createHash("sha256")
            .update(readFileSync("audit/evidence-budget.mjs", "utf8").replaceAll("\r\n", "\n"))
            .digest("hex"),
    );
    assert.equal(data.trials.length, 32);
    let i = 0;
    for (const wire of ["openai", "anthropic", "responses", "google"]) {
        for (const scenario of ["roomy", "tight", "exhausted", "escaping"]) {
            const fixed = data.trials[i++],
                adaptive = data.trials[i++];
            assert.equal(fixed.adaptive, false);
            assert.equal(adaptive.adaptive, true);
            assert.equal(fixed.base, adaptive.base);
            assert.equal(fixed.baseHash, adaptive.baseHash);
            for (const row of [fixed, adaptive]) {
                assert.equal(row.wire, wire);
                assert.equal(row.scenario, scenario);
                assert.equal(row.elapsedUs.length, 10);
                assert.ok(row.elapsedUs.every((x: number) => Number.isSafeInteger(x) && x > 0));
                if (row.final !== null) {
                    assert.match(row.finalHash, /^[a-f0-9]{64}$/);
                    assert.equal(row.accepted, row.final <= row.capacity);
                    assert.equal(row.recoveryEntries, row.accepted ? 0 : 1);
                    assert.equal(row.counts, row.adaptive ? 3 : 1);
                    assert.ok(row.hasNeedle);
                }
            }
            assert.equal(fixed.accepted, scenario === "roomy");
            assert.equal(adaptive.accepted, scenario === "roomy" || scenario === "tight");
            if (scenario === "roomy") assert.equal(adaptive.finalHash, fixed.finalHash);
            if (scenario === "tight") {
                assert.ok(adaptive.incomplete);
                assert.ok(adaptive.packed < fixed.packed);
            }
            if (scenario === "exhausted") {
                assert.equal(adaptive.final, null);
                assert.equal(adaptive.reads, 0);
                assert.equal(adaptive.counts, 1);
                assert.equal(adaptive.recoveryEntries, 0);
            }
            if (scenario === "escaping") {
                assert.ok(adaptive.final > adaptive.capacity);
                assert.ok(adaptive.packed <= adaptive.allowance);
            }
        }
    }
});
