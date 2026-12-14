// Read fresh local profiles from one isolated node --test run. Emit only
// the declared paths, selected function names and aggregate call counts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [, , directory, testLog] = process.argv;
assert.ok(directory && testLog, "Expected V8 profile directory and test output file");
const log = readFileSync(testLog, "utf8");
const number = name => {
    const values = [...log.matchAll(new RegExp("^ℹ " + name + " (\\d+)\\r?$", "gm"))];
    assert.equal(values.length, 1, name);
    return Number(values[0][1]);
};
const tests = number("tests");
const pass = number("pass");
assert.ok(tests > 0 && pass === tests);
for (const name of ["fail", "skipped", "cancelled", "todo"]) assert.equal(number(name), 0);
const url = file => pathToFileURL(resolve(file)).href;
// The public tree ships the suite list, but not the private development journal.
// Only the paths are reused. Every count below comes from this run's profiles.
const { suites } = JSON.parse(readFileSync(new URL("./module-execution.json", import.meta.url), "utf8"));
assert.equal(new Set(suites).size, 16);
const profiles = new Map();
for (const file of readdirSync(directory)) {
    assert.match(file, /^coverage-[\d-]+\.json$/);
    const { result } = JSON.parse(readFileSync(resolve(directory, file), "utf8"));
    const scripts = new Map(result.map(row => [row.url, row]));
    const hits = suites.filter(path => scripts.has(url(path)));
    if (!hits.length) continue; // test runner and helper processes
    assert.equal(hits.length, 1, "Use subprocess isolation");
    assert.ok(!profiles.has(hits[0]), "Use an empty profile directory for each run");
    profiles.set(hits[0], scripts);
}
assert.equal(profiles.size, suites.length);
const calls = [
    ["M01", "cognitive/orchestrator.ts", "prepare", "orchestrator"],
    ["M02", "memory/episodic.ts", "append", "index-disk"],
    ["M03", "memory/semantic.ts", "snapshot", "temporal"],
    ["M04", "memory/procedural.ts", "recallProcedure", "procedural"],
    ["M05", "memory/temporal-graph.ts", "projectHistory", "temporal"],
    ["M06", "retrieval/hybrid-search.ts", "openContextIndex", "vector"],
    ["M07", "retrieval/reranker.ts", "rank", "reranker"],
    ["M08", "cognitive/query-planner.ts", "planQueries", "query-plan"],
    ["M09", "reasoning/recursive-engine.ts", "aggregateEvents", "query-plan"],
    ["M09", "reasoning/task-partition.ts", "partition", "query-plan"],
    ["M10", "compression/async-compaction.ts", "acquire", "dag"],
    ["M11", "compression/emergency-recovery.ts", "recover", "orchestrator"],
    ["M12", "memory/consolidation.ts", "groupEvents", "vector"],
    ["M13", "compression/cache-optimizer.ts", "lookup", "vector"],
    ["M14", "code-intelligence/ast-index.ts", "parseSymbols", "ast"],
    ["M14", "code-intelligence/dependency-graph.ts", "dependencies", "ast"],
    ["M14", "code-intelligence/repository-map.ts", "openRepositoryIndex", "ast"],
    ["M15", "reasoning/evidence-verifier.ts", "plannedEvidence", "query-plan"],
    ["M16", "memory/conflict-resolver.ts", "conflicts", "temporal"],
    ["M17", "memory/experience.ts", "recallLesson", "experience"],
    ["M18", "cognitive/model-router.ts", "route", "model-router"],
    ["M19", "security/memory-policy.ts", "safeForContext", "consent"],
    ["M19", "security/scope-isolation.ts", "isolate", "index-disk"],
    ["M20", "evaluation/metrics.ts", "summarize", "evaluation"],
    ["M20", "evaluation/ablation.ts", "compareContextRuns", "evaluation"],
].map(([id, relative, name, test]) => {
    const path = "src/bc2/" + relative;
    const suite = "tests/bc2-" + test + ".test.ts";
    const script = profiles.get(suite)?.get(url(path));
    const selected = script?.functions.filter(fn => fn.functionName === name);
    assert.equal(selected?.length, 1, path + " / " + name);
    const count = selected[0].ranges[0]?.count;
    assert.ok(Number.isSafeInteger(count) && count > 0, path + " / " + name);
    return { id, path, suite, name, count };
});
assert.equal(new Set(calls.map(row => row.id)).size, 20);
assert.equal(new Set(calls.map(row => row.path)).size, 25);
const git = args => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
let commit = null;
try {
    if (git(["rev-parse", "--show-prefix"]) === "engine/" && !git(["status", "--porcelain", "--", "src", "tests", "kernel"])) {
        commit = git(["rev-parse", "HEAD"]);
    }
} catch { /* ZIP downloads have no revision metadata. */ }
console.log(JSON.stringify({ commit, node: process.version, platform: process.platform, tests, pass, suites, calls }, null, 2));
