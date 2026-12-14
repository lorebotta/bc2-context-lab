import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("compiled bookmark sample receipts and page counts match the original UTF-8 bytes", () => {
    const report = JSON.parse(readFileSync("audit/bookmark-smoke.json", "utf8"));
    const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    const bytes = Buffer.from("bookmark " + "A界🦀é".repeat(6500) + " fine");
    assert.equal(report.source, sha(bytes));
    assert.equal(report.script, sha(readFileSync("audit/bookmark-smoke.mjs", "utf8").replaceAll("\r\n", "\n")));
    assert.equal(report.rounds.length, 5);
    const times: number[] = [];
    let pages = 0;
    for (const run of report.rounds) {
        assert.equal(run.length, 64);
        const distinct = new Set<string>();
        for (const [i, s] of run.entries()) {
            const { startByte, endByte, maxBytes, receipt, ms } = s;
            const key = [startByte, endByte, maxBytes].join("/");
            distinct.add(key);
            const first = report.rounds[0][i];
            assert.deepEqual([startByte, endByte, maxBytes], [first.startByte, first.endByte, first.maxBytes]);
            assert.ok(startByte >= 0 && startByte < 4096 && startByte < endByte && endByte <= bytes.length);
            assert.equal(receipt, sha(bytes.subarray(startByte, endByte)));
            assert.equal(maxBytes, [31, 127, 1024, 4096][i % 4]);
            let size = 0,
                count = 1;
            const chars = new TextDecoder("utf8", { fatal: true }).decode(bytes.subarray(startByte, endByte));
            for (const scalar of chars) {
                const width = Buffer.byteLength(scalar);
                if (size + width > maxBytes) {
                    count++;
                    size = 0;
                }
                size += width;
            }
            assert.equal(s.pages, count);
            pages += count;
            assert.ok(Number.isFinite(ms) && ms > 0);
            times.push(ms);
        }
        assert.equal(distinct.size, 64);
    }
    assert.equal(report.pages, pages);
    assert.equal(report.trials, times.length);
    times.sort((a, b) => a - b);
    for (const p of [50, 95, 99]) assert.equal(report["p" + p], times[Math.ceil((times.length * p) / 100) - 1]);
});
