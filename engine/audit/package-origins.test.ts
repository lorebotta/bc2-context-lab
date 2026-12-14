import assert from "node:assert/strict";
import test from "node:test";
import { evidenceAtPin } from "./file-evidence.ts";
import { packageOrigins, summarizeOrigins } from "./package-origins.ts";

const rows = evidenceAtPin();
const byPath = new Map(rows.map(row => [row.path, row]));
const data = packageOrigins(rows);
test("map imported package names to their declarations without treating an entire barrel as covered", () => {
    const testPath = "tests/adapter-google.test.ts";
    const source = "kernel/src/wire/google.ts";
    const hits = data.links.filter(link => link.test === testPath && link.source === source);
    assert.ok(hits.some(hit => hit.name === "googleToCore" && hit.line === 92 && !hit.typeOnly));
    assert.ok(hits.some(hit => hit.name === "GooglePart" && hit.line === 21 && hit.typeOnly));
    assert.ok(!data.links.some(link => link.test === testPath && link.source === "kernel/src/wire/responses.ts"));
    assert.ok(data.links.some(link => link.test === testPath && link.source === "kernel/src/types.ts"
        && link.name === "CoreMessage" && link.typeOnly));
});

test("destructured dynamic imports, positional Promise.all and import types stay distinct", () => {
    for (const test of ["tests/watchdog-health.test.ts", "tests/watchdog-health-daemon.test.ts"]) {
        const links = data.links.filter(link => link.test === test && link.spec === "acp-kernel");
        assert.deepEqual(links.map(link => link.name), ["defaultConfig"]);
        assert.ok(!links[0].typeOnly);
    }
    const types = data.links.filter(link => link.test === "tests/issue4288-preflight-stale-baseline-fit-exit.test.ts"
        && link.typeOnly && link.name === "CoreMessage");
    assert.ok(types.some(link => link.importLine === 189));
    assert.ok(types.some(link => link.importLine === 247));
    const ns = data.links.filter(link => link.test === "tests/wire-contract.test.ts" && link.reviewedLine);
    assert.equal(ns.length, 32);
    assert.ok(ns.some(link => link.name === "COMPRESS_TOOL" && link.reviewedLine === 443));
    assert.ok(ns.some(link => link.name === "DEFAULT_CCR_CONFIG" && link.reviewedLine === 567));
    assert.deepEqual(data.unresolved.map(gap => [gap.test, gap.name, gap.typeOnly, gap.reason]), [
        ["kernel/tests/protected-latest.test.ts", "SessionState", true, "missing declaration"],
        ["kernel/tests/regression-features.test.ts", "SessionState", true, "missing declaration"],
    ]);
});

test("original paths, lines and package entrypoints remain independently verifiable", () => {
    for (const hit of data.links) {
        assert.ok(byPath.get(hit.entry)?.directTests.includes(hit.test));
        assert.ok(hit.line > 0 && hit.line <= (byPath.get(hit.source)?.lines ?? 0));
        assert.ok(hit.importLine > 0 && hit.importLine <= (byPath.get(hit.test)?.lines ?? 0));
    }
    const summary = summarizeOrigins(data);
    assert.equal(summary.unresolved, data.unresolved.length);
    assert.equal(summary.packages, 5);
    assert.equal(summary.declarations, 174);
    assert.equal(summary.tests, 881);
    assert.equal(summary.sources, 41);
    assert.equal(summary.pairs, 1801);
    assert.equal(summary.links, 2217);
    assert.equal(summary.typeOnly, 572);
    assert.equal(summary.digest, "4d88b59c593e7dd8ab6813f2a7c9f814af3f462ce3382fd032e479f7831c7846");
    for (const entry of new Set(data.links.map(link => link.entry))) {
        const tests = new Set(data.links.filter(link => link.entry === entry).map(link => link.test));
        for (const testPath of byPath.get(entry)!.directTests) assert.ok(tests.has(testPath), testPath);
    }
});

test("only blobs at the pin supply source text", () => {
    const row = byPath.get("kernel/src/wire/google.ts")!;
    assert.throws(() => packageOrigins(rows.map(r => r === row ? { ...r, sha256: "0".repeat(64) } : r)),
        /kernel\/src\/wire\/google\.ts/);
});
