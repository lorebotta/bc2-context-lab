import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";

test("measured-only projection evidence covers all four wires, including nonprogress and unknown charges", () => {
    const { window, reserved, scenarios } = JSON.parse(readFileSync("audit/phase1-offline.json", "utf8")).checks
        .foldProjection;
    const pending = new Set(
        ["openai", "google", "anthropic", "responses"].flatMap((wire) =>
            [6000, 22000, 28000, 23000, 24000].map((size) => wire + "-" + size),
        ),
    );
    for (const { size, wire, readings, exact, folds, status, sends } of scenarios) {
        assert.ok(pending.delete(wire + "-" + size));
        assert.equal(readings.length, exact.length);
        assert.equal(readings[0] + reserved > window, size !== 6000);
        if (size === 23000 || size === 24000) {
            assert.equal(status, 413);
            assert.equal(sends, 0);
            assert.equal(folds, 0);
            assert.equal(readings[1], size === 24000 ? readings[0] : null);
            continue;
        }
        assert.equal(status, 200);
        assert.equal(sends, 1);
        assert.equal(folds, size === 6000 ? 0 : size === 22000 ? 1 : 2);
        assert.deepEqual(exact, folds === 0 ? [0, 0] : folds === 1 ? [0, 1, 1, 1] : [0, 1, 1, 3, 3]);
        for (let i = 0; i < readings.length; i++) {
            assert.ok(Number.isSafeInteger(readings[i]) && readings[i] > 0);
            assert.equal(readings[i], readings[exact[i]]);
            if (i > 0 && exact[i] === i) {
                assert.ok(readings[i - 1] + reserved > window);
                assert.ok(readings[i] < readings[i - 1]);
            }
        }
        assert.ok(readings.at(-1) + reserved <= window);
    }
    assert.equal(pending.size, 0);
});

test("ordered digest evidence covers measured nonprogress, conflict and both queue limits", () => {
    const { initial, full, partial, plateau, conflict, window, reserved } =
        JSON.parse(readFileSync("audit/phase1-offline.json", "utf8")).checks.digestBatch;
    assert.equal(initial, 362186);
    assert.ok(initial + reserved > window);
    assert.equal(window, 262144);
    assert.equal(reserved, 1024);
    assert.deepEqual(plateau, { plateau: [initial, initial], blocks: 0 });
    assert.deepEqual(conflict, { stagedConflict: 409, blocks: 0, sends: 0 });
    assert.equal(full.input, initial);
    assert.ok(full.bytes >= 5500000 && full.projectedBytes > 0 && full.projectedBytes < full.bytes);
    assert.ok(full.folds > 32 && full.folds <= 128);
    assert.equal(full.verified, 121);
    assert.equal(full.forwardedInput, 230401);
    assert.ok(full.forwardedInput + reserved <= window);
    assert.equal(partial.spareTokens, 1);
    assert.equal(partial.status, 200);
    assert.equal(partial.sends, 1);
    assert.ok(partial.sentBytes > 0 && partial.sentBytes < full.bytes);
    assert.equal(partial.readings[0], initial);
    assert.ok(partial.readings[1] > partial.spareTokens);
    assert.deepEqual(partial.readings.slice(2), [full.forwardedInput, full.forwardedInput]);
});

test("provider summaries and tier distillation retain attempt limits while testing the private plan", () => {
    const { flat, tiers, empty } = JSON.parse(readFileSync("audit/phase1-offline.json", "utf8")).checks.orderedSummary;
    assert.deepEqual(flat, { flatSummary: 413, calls: 4, blocks: 0 });
    assert.deepEqual(empty, { armedAfter: 3, next: 1 });
    assert.deepEqual(tiers, [false, true].map((accept) => ({ accept, calls: 2, trials: 1, liveChanged: false })));
});

test("rejected citations release all leases without publishing or sending", () => {
    const { invalid, cases, counts } = JSON.parse(readFileSync("audit/phase1-offline.json", "utf8")).checks.summaryCitations;
    assert.deepEqual(invalid, ["message", "block"].map((invalidCitation) => ({
        invalidCitation, status: 502, code: "INTEGRITY_ERROR", calls: 1, sends: 0, blocks: 0, jobs: 0,
    })));
    assert.equal(cases.length, 3);
    assert.ok(counts.pass > 660);
    assert.equal(counts.fail + counts.cancelled, 0);
    assert.equal(counts.tests, counts.pass + counts.skipped);
});

test("replay evidence distinguishes late refusal, HTTP replay and prior upstream controls", () => {
    const { lateStub, exactReplay } = JSON.parse(readFileSync("audit/phase1-offline.json", "utf8")).checks;
    assert.deepEqual(lateStub.before, { attempts: 2, priced: 1, newBlocks: 1, credits: 13560, cached: 1 });
    assert.deepEqual(lateStub.after, { attempts: 2, priced: 0, newBlocks: 0, credits: 0, cached: 0 });
    assert.deepEqual(exactReplay.http, { initial: 400, repeated: 413, exact: true, sends: 1 });
    assert.equal(exactReplay.cases.length, 5);
    for (const { counts, skips } of [exactReplay, exactReplay.upstream, lateStub]) {
        assert.equal(counts.fail + counts.cancelled, 0);
        assert.equal(counts.skipped, skips.length);
        assert.equal(counts.tests, counts.pass + counts.skipped);
    }
});

test("provisional receipt, reentrancy, usage and isolated WAL results preserve whole fold groups", () => {
    const data = JSON.parse(readFileSync("audit/phase1-offline.json", "utf8")).checks.provisionalFolds;
    assert.equal(data.before.length, 2);
    for (const row of data.before) {
        assert.equal(row.newBlocks, 2);
        assert.equal(row.credits, row.batchEffects === "partial" ? 27120 : 13560);
        assert.deepEqual(row.events, [1, 1]);
    }
    assert.equal(data.firstDraftRace.length, 2);
    assert.deepEqual(data.after.map((row: { batchEffects: string }) => row.batchEffects),
        ["copied", "growing", "missing", "partial", "exception", "usage", "ledger", "cancel"]);
    for (const row of data.after) {
        assert.equal(row.attempts, 2);
        assert.equal(row.priced, ["usage", "ledger", "cancel"].includes(row.batchEffects) ? 1 : 0);
        for (const key of ["newBlocks", "credits", "cached", "ledger", "commits", "saves"]) assert.equal(row[key], 0);
        assert.deepEqual(row.events, []);
    }
    assert.deepEqual(data.sqlite, { usageBatch: 33, afterRestart: 33, flat: 0, stale: 0 });
    assert.deepEqual(data.wal.foldsAfterExit, [0, 0, 0, 3]);
    assert.deepEqual(data.scan, { visited: 500, prior: 500, added: 128 });
});

test("measured SQLite commits keep the flow, blocks and fold events together across replies and child exits", () => {
    const { invariant, sqlite, history, wal } = JSON.parse(readFileSync("audit/phase1-offline.json", "utf8")).checks.jointFold;
    const wires = ["openai", "responses", "anthropic", "google"];
    assert.deepEqual(invariant.before, wires.map(InvariantFault => ({
        InvariantFault, status: InvariantFault === "openai" ? 500 : 200, sends: Number(InvariantFault !== "openai"),
    })));
    assert.deepEqual(invariant.after, wires.map(InvariantFault => ({ InvariantFault, status: 500, sends: 0 })));
    const matrix = ["openai", "anthropic", "google", "responses"];
    assert.deepEqual(sqlite.before, matrix.map(usageFailure => ({ usageFailure, status: 200, sends: 1, blocks: 1, usage: 1 })));
    assert.deepEqual(sqlite.after, matrix.map(usageFailure => ({ usageFailure, status: 500, sends: 0, blocks: 0, usage: 0 })));
    assert.deepEqual(sqlite.retry, matrix.map(retriedBatch => ({ retriedBatch, status: 200, sends: 1, blocks: 1, events: 1 })));
    assert.deepEqual(history, { usageBatch: 33, afterRestart: 33, flat: 0, stale: 0 });
    assert.deepEqual(wal.tables, ["egress_flow","egress_state","egress_block_flow","egress_block_state","egress_usage"]);
    assert.deepEqual(wal.jointAfterExit, [[2,2,0,0,0], [2,2,0,0,0], [2,2,0,0,0], [3,3,3,3,3]]);
});
