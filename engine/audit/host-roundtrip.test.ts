import test from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

test("M01 M02 M08 M09 M15 M18 M19 packaged host isolates MCP, scopes budgets, revokes and verifies exact data", () => {
    const report = JSON.parse(readFileSync("audit/host-roundtrip.json", "utf8"));
    assert.equal(
        report.source,
        createHash("sha256")
            .update(readFileSync("audit/host-roundtrip.mjs", "utf8").replaceAll("\r\n", "\n"))
            .digest("hex"),
    );
    assert.deepEqual(report.counts, { perStep: [2, 2], any: 3, all: 1 });
    assert.equal(report.planned, 4);
    assert.equal(report.recovered, 4);
    assert.equal(report.cacheHits, 1);
    assert.equal(report.authority, "data");
    assert.equal(report.revokedReads, 0);
    assert.equal(report.tools, 4);
    assert.equal(report.modelCalls, 0);
    assert.equal(report.userOutput, "SCOPE_DENIED");
    assert.equal(report.tightBudget, "BUDGET_EXCEEDED");
    assert.ok(report.bytes > 0 && report.bytes <= report.allowance);
    assert.doesNotMatch(JSON.stringify(report), /127\.0\.0|project|Bearer|note-/);
});
