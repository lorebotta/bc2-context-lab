import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

// Rows represent successive knowledge cuts, columns independent valid-time
// cuts. Digits are expected source ordinals. No production code as judge.
const a = ["- 1 1 1 1 1 1 1", "- 1 1 2 2 2 2 2", "- 1 1 2 2 3 3 3", "- 1 1 2 2 34 34 3"];
const b = ["- 1 1 1 1 1 1 1", "- 2 2 2 2 2 2 2", "- 2 2 3 3 3 3 3", "- 24 24 34 34 3 3 3"];
const c = ["- - - 1 1 1 1 1", "- - - 1 1 2 2 2", "- - - 1 1 2 2 3", "- 4 4 14 14 24 24 3"];
const empty = "- - - - - - - -";
const oracle = [
    [empty, ...a, a[3], a[2], "- 1 1 2 2 37 37 37"],
    // The denial remains open past the transition to a third value.
    [empty, ...b, b[3], "- 24 24 4 4 - - -", "- 247 247 47 47 7 7 7"],
    [empty, ...c, c[3], c[2], "- - - 1 1 27 27 37"],
];
test("M05 history lookup matches the labeled ordinal grid, conflicts, source receipts and no-answer cases", (t) => {
    const data = JSON.parse(readFileSync("audit/claim-history.json", "utf8"));
    assert.equal(
        data.source,
        createHash("sha256")
            .update(readFileSync("audit/claim-history.mjs", "utf8").replaceAll("\r\n", "\n"))
            .digest("hex"),
    );
    assert.equal(data.sessions.length, 3);
    for (const mode of ["history", "latest"]) {
        let exact = 0,
            tp = 0,
            fp = 0,
            fn = 0,
            emptyCases = 0,
            emptyHits = 0,
            reads = 0,
            cited = 0,
            bytes = 0;
        const times: number[] = [];
        for (const [story, session] of data.sessions.entries()) {
            assert.equal(session.rows.length, 64);
            assert.equal(session.writes.length, 7);
            for (const [i, pair] of session.rows.entries()) {
                const k = Math.floor(i / 8),
                    v = i % 8;
                assert.deepEqual(pair.cuts, [k, [0, 10, 19, 20, 29, 30, 39, 40][v]]);
                assert.equal(pair.first, i % 2 ? "latest" : "history");
                const row = pair[mode],
                    ids: number[] = row.ids;
                const visible = mode === "history" ? k : 7;
                const expected = oracle[story][k].split(" ")[v].replace("-", "").split("").map(Number);
                assert.deepEqual(ids, oracle[story][visible].split(" ")[v].replace("-", "").split("").map(Number));
                assert.deepEqual(row.unknown, visible >= 5 ? [5] : []);
                assert.deepEqual(row.withdrawn, visible >= 6 ? [story === 1 ? 3 : 4] : []);
                for (const [j, id] of ids.entries()) {
                    // Label the incompatible pairs independently per story.
                    const pairs = [["34", "37"], ["24", "34", "27"], ["14", "24", "27"]][story];
                    const edges = ids.filter((other) => pairs.includes([id, other].sort().join("")));
                    assert.deepEqual(row.edges[j], edges);
                    assert.equal(row.status[j], edges.length ? "disputed" : "candidate");
                }
                assert.equal(row.reads, visible * 2);
                assert.ok(row.cited >= ids.length + row.unknown.length + row.withdrawn.length);
                assert.ok(row.wall > 0 && row.bytes > 0 && row.bytes <= 65536 && row.rss > 0 && row.cpu >= 0);
                if (ids.join() === expected.join()) exact++;
                if (!expected.length) {
                    emptyCases++;
                    if (!ids.length) emptyHits++;
                }
                tp += ids.filter((id) => expected.includes(id)).length;
                fp += ids.filter((id) => !expected.includes(id)).length;
                fn += expected.filter((id) => !ids.includes(id)).length;
                reads += row.reads;
                cited += row.cited;
                bytes += row.bytes;
                times.push(row.wall);
            }
        }
        times.sort((a, b) => a - b);
        t.diagnostic(
            JSON.stringify({
                mode,
                exact,
                tp,
                fp,
                fn,
                emptyCases,
                emptyHits,
                reads,
                cited,
                bytes,
                us: [0.5, 0.95, 0.99].map((q) => times[Math.ceil(q * times.length) - 1]),
            }),
        );
        if (mode === "history") assert.equal(exact, 192);
        else assert.ok(exact < 192);
    }
});
