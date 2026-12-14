import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import test from "node:test";
import { evidenceAtPin } from "./file-evidence.ts";
import type { collectFixtures } from "./kernel-fixtures.ts";

test("the inherited fixture baseline accounts for every kernel test and never reports a clean compile", () => {
    const data: ReturnType<typeof collectFixtures> = JSON.parse(readFileSync("audit/kernel-fixtures.json", "utf8"));
    const all = evidenceAtPin().filter(row => row.path.startsWith("kernel/tests/") && row.path.endsWith(".test.ts"));
    assert.equal(data.total, 171);
    assert.equal(data.total, all.length);
    assert.equal(data.exit, 2);
    assert.equal(data.count, 793);
    assert.equal(data.affected, 125);
    assert.equal(data.affected, data.files.filter(file => file.findings.length).length);
    assert.equal(data.config, createHash("sha256").update(readFileSync("audit/tsconfig.kernel-tests.json", "utf8")
        .replaceAll("\r\n", "\n")).digest("hex"));
    const codes: Record<string, number> = {};
    assert.deepEqual(data.files.map(f => f.path), all.map(f => f.path));
    for (const [index, file] of data.files.entries()) {
        const original = all[index];
        assert.equal(file.oid, original.oid);
        assert.equal(file.lines, original.lines);
        assert.equal(data.pin, original.pin);
        for (const [line, column, code] of file.findings) {
            assert.ok(line >= 1 && line <= file.lines && column > 0 && code > 0);
            codes[code] = (codes[code] ?? 0) + 1;
        }
    }
    assert.deepEqual(codes, data.codes);
    assert.equal(Object.values(codes).reduce((a, b) => a + b), data.count);
    assert.equal(codes[2305], 2);
});
