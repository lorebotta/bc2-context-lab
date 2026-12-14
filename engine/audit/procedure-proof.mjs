// Fixed local audit command. No command, argument or environment is read
// from retrieved text, the SQLite archive or the procedure being evaluated.
import { openContextIndex, restoreContextIndex } from "../dist/index.js";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename, dirname } from "node:path";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const source = (path) => hash(readFileSync(path, "utf8").replaceAll("\r\n", "\n"));
const git = (...args) =>
    execFileSync("git", args, { encoding: "utf8", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
const commit = git("rev-parse", "HEAD").trim();
const test = "audit/claim-history.test.ts",
    data = "audit/claim-history.json";
git(
    "diff",
    "--exit-code",
    "HEAD",
    "--",
    "src",
    test,
    data,
    "audit/claim-history.mjs",
    "audit/preload-local.mjs",
    "audit/local-sockets.mjs",
);
const environment = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    test: source(test),
    data: source(data),
    harness: source("audit/preload-local.mjs"),
    isolation: source("audit/local-sockets.mjs"),
};
const args = ["--import", "./audit/preload-local.mjs", "--test", "--test-reporter=tap", test];
const start = Date.now();
const workflow = {
    schema: 1,
    id: "check-temporal-grid",
    version: "v1",
    commit,
    environment: hash(JSON.stringify(environment)),
    context: "Check the labels on the development grid",
    prerequisites: ["Pinned claim-history fixture"],
    commands: ["node " + args.join(" ")],
    expected: "# pass 1",
    failures: ["Fixture or digest mismatch"],
    risks: ["read"],
    expiresAt: start + 60000,
};
const child = spawnSync(process.execPath, args, { timeout: 15000, maxBuffer: 65536, windowsHide: true });
assert.equal(child.status, 0);
assert.equal(child.stderr.length, 0);
const completedAt = Date.now();
const output = child.stdout.toString("utf8");
assert.deepEqual(Buffer.from(output), child.stdout);
const lines = output.split(/\r?\n/);
assert.ok(lines.some((line) => line.startsWith("ok 1 - M05 history lookup")));
for (const line of ["# tests 1", "# pass 1", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0"])
    assert.ok(lines.includes(line));
assert.ok(!output.includes(process.cwd()) && !output.includes(tmpdir()));
const proof = {
    schema: 2,
    workflowSha256: hash(JSON.stringify(workflow)),
    commit,
    environment: workflow.environment,
    completedAt,
    exitCode: child.status,
    observed: lines.find((line) => line.startsWith("# pass ")),
    outputSha256: hash(child.stdout),
};
const bytes = [Buffer.from(JSON.stringify(workflow)), child.stdout, Buffer.from(JSON.stringify(proof))];
const ok = (result) => {
    assert.ok(result.ok, result.code);
    return result.value;
};
const scope = { principalId: "operator", scopeId: "audit", sessionId: "isolated", version: 1 };
let calls = 0,
    active = true;
const host = {
    authorize: () => scope,
    async readSource(s, originRef) {
        calls++;
        const seq = Number(originRef.slice(1));
        return {
            ...s,
            originRef,
            seq,
            occurredAt: seq === 1 ? start : completedAt,
            visibility: "indexable",
            bytes: bytes[seq - 1],
        };
    },
    requireProcedureOutput: true,
    localProcedure(s, id, rev) {
        assert.deepEqual(s, scope);
        assert.equal(rev, 3);
        if (!active || id !== workflow.id) return null;
        return {
            version: workflow.version,
            commit,
            environment: workflow.environment,
            status: "passed",
            workflowRef: "e1",
            workflowSha256: proof.workflowSha256,
            proofRef: "e3",
            proofSha256: hash(bytes[2]),
            output: { originRef: "e2", sha256: hash(child.stdout) },
        };
    },
    localTokenizer: { revision: "bytes", count: (text) => ({ revision: "bytes", upper: Buffer.byteLength(text) }) },
};
const parent = realpathSync(tmpdir()),
    dirs = [],
    handles = [];
function directory() {
    const path = mkdtempSync(join(parent, "bc2-procedure-"));
    dirs.push(path);
    return path;
}
function open(privateDirectory) {
    const index = openContextIndex(host, { privateDirectory });
    handles.push(index);
    return index;
}
const req = { id: workflow.id, revision: 3, maxTokens: 8192 };
const reads = [],
    wallUs = [];
async function measure(index) {
    calls = 0;
    const before = performance.now();
    const result = ok(await index.recallProcedure(req));
    wallUs.push(Math.round(1000 * (performance.now() - before)));
    reads.push(calls);
    assert.equal(result.tokens.upper, Buffer.byteLength(result.json));
    return result.json;
}
try {
    const index = open(directory());
    for (const n of [1, 2, 3]) ok(await index.ingest({ originRef: "e" + n }));
    const original = await measure(index);
    const backupDirectory = directory(),
        privateDirectory = directory();
    const manifest = ok(await index.backup(backupDirectory));
    index.close();
    ok(restoreContextIndex(host, { backupDirectory, privateDirectory, currentManifest: () => manifest }));
    const recovered = open(privateDirectory);
    const restored = await measure(recovered);
    assert.equal(restored, original);
    const view = JSON.parse(restored);
    const loaded = [];
    for (const [i, mark] of view.supports.entries()) {
        const chunks = [];
        let cursor = undefined;
        for (let page = 0; page < 20; page++) {
            const result = ok(await recovered.loadBookmark({ ref: mark.ref, revision: 3, cursor }));
            chunks.push(result.bytes);
            if (result.nextByte === null) break;
            cursor = result.nextByte;
        }
        const raw = Buffer.concat(chunks);
        assert.deepEqual(raw, bytes[[0, 2, 1][i]]);
        loaded.push(hash(raw));
    }
    active = false;
    const before = calls;
    const result = await recovered.recallProcedure(req);
    assert.equal(result.code, "SCOPE_DENIED");
    assert.equal(calls, before);
    const runner = source(new URL(import.meta.url));
    const report = {
        runner,
        environment,
        workflow,
        proof,
        output,
        view,
        manifest,
        loaded,
        original: hash(original),
        restored: hash(restored),
        invalidated: result.code,
        reads,
        wallUs,
    };
    writeFileSync("audit/procedure-proof.json", JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
} finally {
    for (const handle of handles) handle.close();
    for (const path of dirs) {
        assert.equal(realpathSync(path), path);
        assert.equal(dirname(path), parent);
        assert.ok(basename(path).startsWith("bc2-procedure-"));
        rmSync(path, { recursive: true, maxRetries: 3 });
    }
}
