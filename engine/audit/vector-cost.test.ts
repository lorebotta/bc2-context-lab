import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

type Sample = {
    i: number;
    digest: string;
    firstMs: number;
    warmMs: number[];
    medianMs: number;
    vectorizeMs: number;
    appendMs: number;
};
type Report = {
    cpu: string;
    dimension: number;
    node: string;
    checkpoints: Sample[];
    checksums: Record<string, string>;
};
const read = (suffix: string): Report => JSON.parse(readFileSync("audit/vector-cost" + suffix + ".json", "utf8"));

test("the quota and matrix experiments keep every ordered receipt on all ten vector checkpoints", () => {
    const baseline = read("-scan");
    const driver = "audit/vector-cost.ts";
    assert.equal(
        baseline.checksums[driver],
        createHash("sha256").update(readFileSync(driver, "utf8").replaceAll("\r\n", "\n")).digest("hex"),
    );
    for (const r of [baseline, read("-quota"), read("")]) {
        assert.equal(r.cpu, baseline.cpu);
        assert.equal(r.node, baseline.node);
        assert.equal(r.dimension, 64);
        assert.equal(r.checksums[driver], baseline.checksums[driver]);
        assert.equal(r.checkpoints.length, 10);
        for (const [k, row] of r.checkpoints.entries()) {
            assert.equal(row.i, (k + 1) * 1000);
            assert.match(row.digest, /^[0-9a-f]{64}$/);
            assert.equal(row.digest, baseline.checkpoints[k].digest);
            assert.equal(row.warmMs.length, 5);
            assert.equal(row.medianMs, [...row.warmMs].sort((a, b) => a - b)[2]);
            assert.ok(
                [row.firstMs, row.appendMs, row.vectorizeMs, ...row.warmMs].every((x) => Number.isFinite(x) && x > 0),
            );
        }
    }
});
