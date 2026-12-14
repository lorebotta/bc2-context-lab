import { strict as assert } from "node:assert";
import test from "node:test";
import { diffEgressView, egressReplay, type EgressViewRow } from "../src/storage/egress-state.js";
function row(n: number, text = "raw"): EgressViewRow {
    return {
        msgid: "",
        tokens: 1,
        type: "text",
        bytes: JSON.stringify({ id: "h_" + String(n).padStart(16, "0"), contentType: "text", role: "user", text }),
    };
}
test("a fold and simultaneous truncation retain references of idless survivors", () => {
    const prev = [1, 2, 3, 4, 5, 6].map((n) => ({ ...row(n), rid: n }));
    const next = [row(1, "short"), row(5, "short"), row(6)];
    const ops = diffEgressView(prev, next);
    assert.deepEqual(
        next.map((r) => r.rid),
        [1, 5, 6],
    );
    assert.deepEqual(
        egressReplay(prev, ops).map((r) => r.bytes),
        next.map((r) => r.bytes),
    );
});
test("an edit before an exact anchor cannot consume a row after the anchor", () => {
    const prev = [
        { ...row(1), rid: 1 },
        { ...row(2), rid: 2 },
    ];
    const next = [row(3), row(1)];
    const ops = diffEgressView(prev, next);
    assert.deepEqual(
        egressReplay(prev, ops).map((r) => r.bytes),
        next.map((r) => r.bytes),
    );
});
test("replay reconstructs all short sequences including repeated occurrences and moves", () => {
    const samples: EgressViewRow[][] = [[]];
    let last: EgressViewRow[][] = [[]];
    for (let i = 0; i < 4; i++) {
        last = last.flatMap((rows) => [row(1), row(2), row(1, "edit")].map((r) => [...rows, r]));
        samples.push(...last);
    }
    for (const a of samples)
        for (const b of samples) {
            const prev = a.map((r, i) => ({ ...r, rid: i + 1 }));
            const next = b.map((r) => ({ ...r }));
            const ops = diffEgressView(prev, next);
            const replay = egressReplay(prev, ops);
            assert.deepEqual(
                replay.map((r) => [r.bytes, r.rid]),
                next.map((r) => [r.bytes, r.rid]),
            );
            assert.equal(new Set(next.map((r) => r.rid)).size, next.length);
        }
});
test("an unchanged prefix and plain new tail need no JSON decoding", (t) => {
    const prev = Array.from({ length: 100 }, (_, i) => ({ ...row(i), rid: i + 1 }));
    const next = [...prev.map((r) => ({ ...r, rid: undefined })), row(100), row(101)];
    const parse = t.mock.method(JSON, "parse");
    const ops = diffEgressView(prev, next, 120);
    const calls = parse.mock.callCount();
    parse.mock.restore();
    assert.equal(calls, 0);
    assert.deepEqual(
        next.map((r) => r.rid),
        [...prev.map((r) => r.rid), 121, 122],
    );
    assert.deepEqual(
        ops.map((op) => op.type),
        ["I", "I"],
    );
    assert.deepEqual(
        egressReplay(prev, ops).map((r) => r.bytes),
        next.map((r) => r.bytes),
    );
});

test("appending a split part must retire its previously single head", () => {
    const head = { ...row(1), msgid: "element", rid: 10 };
    const next = [{ ...head }, { ...row(2), msgid: "element", partNum: 1 }];
    const ops = diffEgressView([head], next, 12);
    assert.deepEqual(
        ops.map((op) => op.type),
        ["D", "I", "I"],
    );
    assert.deepEqual(
        next.map((r) => r.rid),
        [13, 14],
    );
});
