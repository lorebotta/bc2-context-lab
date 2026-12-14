import test from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { summarize } from "./egress-cpu.ts";

const frame = (id: number, functionName: string, url: string, ...children: number[]) =>
    ({ id, children, callFrame: { functionName, url } });

const sample = {
    startTime: 1000, endTime: 13000,
    nodes: [
        frame(1, "(root)", "", 2, 5, 6),
        frame(2, "read", "file:///PRIVATE_HOME/repo/src/a.ts?token=PRIVATE", 3),
        frame(3, "read", "file:///PRIVATE_HOME/repo/src/a.ts", 4),
        frame(4, "run", "node:sqlite"),
        frame(5, "(idle)", ""),
        frame(6, "PRIVATE DATA", "file:///other/unknown.ts"),
    ],
    samples: [3, 4, 4, 5, 6, 2],
};

test("egress CPU profile reports self and inclusive samples without counting recursion twice", () => {
    const report = summarize(sample, "file:///PRIVATE_HOME/repo/");
    assert.equal(report.durationMs, 12);
    assert.equal(report.samples, 6);
    assert.equal(report.idle, 1);
    assert.equal(report.busy, 5);
    assert.deepEqual(report.project, [{ file: "src/a.ts", name: "read", self: 2, stack: 4 }]);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE|unknown|file:\/\/|token=/);
});

test("egress CPU profile fails on inconsistent stack identities", () => {
    assert.throws(() => summarize({ ...sample, samples: [111] }));
    assert.throws(() => summarize({ ...sample, nodes: [...sample.nodes, sample.nodes[0]] }));
    assert.throws(() => summarize({ ...sample, nodes: [frame(1, "cycle", "", 1)], samples: [1] }));
    assert.throws(() => summarize({ ...sample, nodes: [frame(1, "", "", 3), frame(2, "", "", 3), frame(3, "", "", 0)] }));
});

test("recorded benchmark profile covers the main request and the three append reads", () => {
    const data = JSON.parse(readFileSync("audit/egress-cpu.json", "utf8"));
    assert.match(data.sha256, /^[0-9a-f]{64}$/);
    assert.ok(data.busy > 0 && data.idle >= 0);
    assert.equal(data.samples, data.idle + data.busy);
    assert.ok(data.durationMs > 0);
    const stack = (name: string, rows = data.project) => {
        const row = rows.find((r: { name: string }) => r.name === name);
        assert.ok(row && row.self >= 0 && row.stack >= row.self && row.stack <= data.busy);
        return row.stack;
    };
    for (const name of ["rebuildAppendPrefix", "checkAppendAnchor", "checkAppendReplay"])
        assert.ok(stack(name, data.envelope) > 0);
    assert.ok(stack("egressStateRead") > stack("assertStateTwinOfFlow"));
    assert.doesNotMatch(JSON.stringify(data), /file:\/\/|\\Users\\|node_modules/);
});
