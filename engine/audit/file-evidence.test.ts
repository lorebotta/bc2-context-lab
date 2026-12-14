import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { evidenceAtPin, filesFor, gaps, summarize } from "./file-evidence.ts";

test("inclusive gap arithmetic rejects ambiguous readings", () => {
    assert.deepEqual(gaps(9, [[2, 4], [5, 6], [8, 8]]), [[1, 1], [7, 7], [9, 9]]);
    assert.deepEqual(gaps(1, []), [[1, 1]]);
    assert.deepEqual(gaps(0, []), []);
    for (const ranges of [[[0, 1]], [[3, 2]], [[1, 2], [2, 3]], [[1, 4]], [[1.5, 2]], [[1, 2, 3]]])
        assert.throws(() => gaps(3, ranges));
});

test("questions never count as a reading and binary provenance stays separate", () => {
    const all = evidenceAtPin();
    const [logger] = filesFor(all, ["--file", "src/logger.ts"]);
    assert.ok(logger.signals.includes("filesystem"));
    for (const row of all) {
        assert.equal(!!row.checklist, !!row.missing?.length, row.path);
        if (row.lines === null || row.review !== null) continue;
        assert.equal(row.status, "unread", row.path);
        assert.deepEqual(row.missing, [[1, row.lines]], row.path);
    }
    const [driver] = filesFor(all, ["--file", "src/storage/driver.ts"]);
    assert.ok(driver.signals.includes("database"));
    assert.deepEqual(driver.imports.filter(spec => spec === "node:sqlite"), ["node:sqlite"]);
    const binaries = all.filter(row => row.status === "binary");
    assert.equal(binaries.length, 43);
    for (const b of binaries) {
        assert.equal(b.binary?.sha256, b.sha256);
        assert.equal(b.review, null);
        assert.equal(b.missing, null);
        assert.equal(b.checklist, null);
    }
    const reviewed = JSON.parse(readFileSync("audit/reviews.json", "utf8"));
    for (const review of reviewed) {
        const [file] = filesFor(all, ["--file", review.path]);
        assert.equal(file.review?.invariant, review.invariant);
        assert.equal(file.review?.risk, review.risk);
        assert.equal(file.review?.test, review.test);
        assert.equal(file.review?.responsibility, review.responsibility);
        assert.equal(file.oid, review.oid);
        assert.equal(file.status, file.missing?.length ? "partial" : "read");
    }
});

test("only exact selectors are accepted and every group can be reproduced", () => {
    const all = evidenceAtPin();
    const summary = summarize(all);
    assert.equal(summary.total.files, 2940);
    assert.equal(summary.total.lines, 829179);
    assert.equal(summary.total.directLinks, 7748);
    assert.equal(summary.total.unread + summary.total.partial + summary.total.read, 2897);
    assert.equal(summary.total.missing + summary.total.inspected, summary.total.lines);
    assert.deepEqual(summary, summarize([...all].reverse()));
    const sample = structuredClone(all);
    sample[0].imports.push("node:module");
    assert.notEqual(summarize(sample).total.digest, summary.total.digest);
    assert.equal(summary.groups.length, 25);
    for (const group of summary.groups)
        assert.equal(filesFor(all, ["--group", group.group]).length, group.files);
    for (const args of [[], ["--file"], ["--file", "../package.json"], ["--group", "."],
        ["--group", "../audit"], ["--group", "src", "more"], ["--other", "src"]])
        assert.throws(() => filesFor(all, args));
});
