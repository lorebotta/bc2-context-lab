import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("M10 packaged API preserves eight synthetic sources and removes only dependent summaries", () => {
    const report = JSON.parse(readFileSync("audit/dag-roundtrip.json", "utf8"));
    const hash = (s: string) => createHash("sha256").update(s).digest("hex");
    assert.equal(report.source, hash(readFileSync("audit/dag-roundtrip.mjs", "utf8").replaceAll("\r\n", "\n")));
    assert.equal(report.trials.length, 5);
    const texts = Array.from(
        { length: 8 },
        (_, i) => "note" + i + " " + ("facts " + i + " ").repeat(800) + "🦀" + "界".repeat(300),
    );
    const hashes = texts.map(hash);
    for (const trial of report.trials) {
        assert.deepEqual(trial.hashes, hashes);
        assert.equal(
            trial.pages,
            texts.reduce((n, text) => n + Math.ceil(Buffer.byteLength(text) / 1024), 0),
        );
        assert.equal(trial.calls, 5);
        assert.ok(trial.elapsed > 0 && trial.reopen > 0);
        assert.deepEqual(trial.nodes, report.trials[0].nodes);
        assert.equal(new Set(trial.nodes.map((node: { id: string }) => node.id)).size, 5);
        for (const [i, node] of trial.nodes.entries()) {
            assert.equal(node.generation, i === 4 ? 2 : 1);
            assert.match(node.id, /^[a-f0-9]{64}$/);
            assert.ok(node.outputTokens > 0 && node.outputTokens < node.inputTokens && node.inputTokens <= 50000);
        }
        assert.deepEqual(trial.removed, [trial.nodes[1].id, trial.nodes[4].id]);
    }
});
