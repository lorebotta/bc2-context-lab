import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { connect, isolatedProject } from "./project-fixture.ts";

const path = (name: string) => fileURLToPath(new URL("../" + name, import.meta.url));
function run(args: string[], input = "") {
    return spawnSync(process.execPath, ["--import", new URL("../engine/audit/preload-local.mjs", import.meta.url).href,
        path("compare.mjs"), ...args], { encoding: "utf8", windowsHide: true, input, timeout: 5000 });
}

test("Node source distribution matches the engine evaluator except for TS imports", () => {
    for (const file of ["metrics", "ablation"]) {
        const part = "src/bc2/evaluation/" + file + ".ts";
        const read = (file: string) => readFileSync(path(file), "utf8").replaceAll("\r\n", "\n");
        assert.equal(read(part), read("engine/" + part).replace('"./metrics.js"', '"./metrics.ts"'));
    }
});

test("feedback compares paired trials, counts missing cases and charges failed attempts", () => {
    const input = [
        "same", "4", "success 1 0.000001 | success 25 0.000025",
        "timeout 99 0.000050 | success 25 0.000012", "incorrect 20 0.000009 | -", "- | overflow 8 0.000005",
    ].join("\r\n");
    const r = run(["memory", "--stdin"], input);
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.mode, "memory");
    assert.equal(out.source, "self-reported");
    assert.equal(out.baseline.success, 1);
    assert.equal(out.baseline.failures.timeout, 1);
    assert.equal(out.baseline.notRun, 1);
    assert.equal(out.baseline.costPerSuccessMicroUsd, 60);
    assert.deepEqual(out.variant.wallUs, { p50: 25000000, p95: 25000000, p99: 25000000 });
    assert.equal(out.variant.failures.overflow, 1);
    assert.equal(out.paired.n, 2);
    assert.equal(out.paired.complete, false);
    assert.equal(out.paired.accuracyDelta, 0.5);
    assert.equal(out.paired.wallReduction, 0.5);
    assert.deepEqual(out.paired.accuracyDelta95, [0, 1]);
    assert.doesNotMatch(r.stdout, /[a-f0-9]{64}|caseId|conditions|treatment|rows/);
    assert.equal(run(["memory", "--stdin"], input).stdout, r.stdout);
});

test("unknown costs and small samples stay unknown, down to a microsecond", () => {
    for (const mode of ["compression", "both"]) {
        const r = run([mode, "--stdin"], "same\n1\ndenied 0.000001 0 | success 0.1 ?\n");
        assert.equal(r.status, 0);
        const out = JSON.parse(r.stdout);
        assert.equal(out.mode, mode);
        assert.equal(out.baseline.totalWallUs, 1);
        assert.equal(out.baseline.costPerSuccessMicroUsd, null);
        assert.equal(out.variant.totalMicroUsd, null);
        assert.equal(out.paired.costPerSuccessReduction, null);
        assert.equal(out.paired.accuracyDelta95, null);
        assert.equal(out.paired.complete, true);
    }
});

test("invalid or unmatched input never echoes text or produces a partial report", () => {
    const secret = "PRIVATE_EXAMPLE_DO_NOT_PRINT";
    const good = "success 1 ? | error 2 ?";
    for (const input of [
        "different\n1\n" + good, "same\n2\n" + good, "same\n1\n" + good + "\n" + secret,
        ...[secret, "success -1 ?", "success 1e4 0", "success 0.0000001 0", "success 1 0.0000001",
            "success 1 9999999999999", "correct 1 1", "success 1 0 " + secret].map(left => "same\n1\n" + left + " | error 1 ?"),
        "same\n1\n- | -", "same\n65\n", "same\n0\n", "same\n1\n" + secret.repeat(5000),
    ]) {
        const r = run(["memory", "--stdin"], input);
        assert.equal(r.status, 2);
        assert.equal(r.stdout, "");
        assert.doesNotMatch(r.stderr, /PRIVATE_EXAMPLE|Users[\\/]|file:\/\/|Error:/);
    }
    const r = run([secret, "--stdin"]);
    assert.equal(r.status, 2);
    assert.doesNotMatch(r.stderr + r.stdout, /PRIVATE_EXAMPLE/);
});

test("the Italian table shows incomplete pairs, unknown prices and direction without printing inputs", () => {
    const r = run(["memory", "--it", "--stdin", "--markdown"],
        "same\n3\nincorrect 9 ? | success 7 ?\ntimeout 15 0 | success 5 ?\nsuccess 1 1 | -\n");
    assert.equal(r.status, 0);
    assert.match(r.stdout, /Coppie complete.*2\/3/);
    assert.match(r.stdout, /Successi.*1\/3.*2\/3/);
    assert.match(r.stdout, /Costo per successo.*n\.d\..*n\.d\./);
    assert.match(r.stdout, /100\.00 pp/);
    assert.doesNotMatch(r.stdout, /incorrect 9|timeout 15/);
});

test("memory prompts give the same task to both clients and keep the key out of the follow-up", () => {
    for (const args of [["prompts"], ["prompts", "--it"]]) {
        const r = run(args);
        assert.equal(r.status, 0);
        const [first, second, grade] = r.stdout.trim().split("\n\n");
        const codes = first.match(/\b[A-F0-9]{10}\b/g)!;
        assert.equal(codes.length, 2);
        assert.notEqual(codes[0], codes[1]);
        assert.ok(!codes.some(c => second.includes(c)));
        assert.ok(grade.includes(codes[1]) && grade.includes("UNKNOWN"));
        assert.ok(!grade.includes(codes[0]));
    }
});

test("the project named in each follow-up locates the original decision in a fresh read-only MCP session", async () => {
    for (const flags of [[], ["--it"]]) {
        const p = isolatedProject();
        try {
            const r = run(["prompts", ...flags]);
            assert.equal(r.status, 0);
            const [first, second] = r.stdout.trim().split("\n\n");
            const query = second.match(/Orion-[a-f0-9]{6}/)?.[0];
            assert.ok(query && first.includes(query));
            const text = first.slice(first.indexOf("\n") + 1);
            const writer = await connect(p.writer);
            try { assert.ok((await writer.call("bc2_remember", { text })).ok); }
            finally { writer.close(); }
            const store = p.reader();
            const reader = await connect(store);
            try {
                const hits = await reader.call("bc2_search", { query });
                assert.equal(hits.value.length, 1);
                const [{ ref, revision }] = hits.value;
                const loaded = await reader.call("bc2_load", { ref, revision });
                assert.equal(loaded.value.authority, "data");
                assert.equal(loaded.value.text, text);
            } finally { reader.close(); store.close(); }
        } finally { p.restore(); }
    }
});
