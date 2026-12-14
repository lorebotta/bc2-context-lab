import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
test("M04 the archived procedure resolves the actual TAP output of the pinned local test", () => {
    const data = JSON.parse(readFileSync("audit/procedure-proof.json", "utf8"));
    const { workflow, proof, output, view, environment, manifest } = data;
    assert.equal(data.runner, hash(readFileSync("audit/procedure-proof.mjs", "utf8").replaceAll("\r\n", "\n")));
    assert.match(workflow.commit, /^[a-f0-9]{40}$/);
    const git = (...args: string[]) =>
        execFileSync("git", args, { encoding: "utf8", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
    git("merge-base", "--is-ancestor", workflow.commit, "HEAD");
    assert.equal(environment.test, hash(git("show", workflow.commit + ":audit/claim-history.test.ts")));
    assert.equal(environment.data, hash(git("show", workflow.commit + ":audit/claim-history.json")));
    assert.equal(environment.harness, hash(git("show", workflow.commit + ":audit/preload-local.mjs")));
    assert.equal(environment.isolation, hash(git("show", workflow.commit + ":audit/local-sockets.mjs")));
    assert.equal(hash(JSON.stringify(environment)), workflow.environment);
    assert.deepEqual(workflow.commands, [
        "node --import ./audit/preload-local.mjs --test --test-reporter=tap audit/claim-history.test.ts",
    ]);
    assert.equal(proof.commit, workflow.commit);
    assert.equal(proof.environment, workflow.environment);
    assert.equal(proof.workflowSha256, hash(JSON.stringify(workflow)));
    assert.equal(proof.outputSha256, hash(output));
    assert.equal(proof.observed, workflow.expected);
    assert.equal(workflow.expected, "# pass 1");
    assert.equal(proof.schema, 2);
    assert.equal(proof.exitCode, 0);
    assert.ok(proof.completedAt < workflow.expiresAt);
    assert.match(output, /^ok 1 - M05 history lookup/m);
    for (const line of ["# tests 1", "# pass 1", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0"])
        assert.ok(output.split(/\r?\n/).includes(line));
    assert.equal(view.authority, "data");
    assert.equal(view.requiresApproval, true);
    assert.deepEqual(view.workflow, workflow);
    assert.deepEqual(view.proof, proof);
    assert.deepEqual(
        view.supports.map((s: { sha256: string }) => s.sha256),
        [proof.workflowSha256, hash(JSON.stringify(proof)), proof.outputSha256],
    );
    assert.deepEqual(
        data.loaded,
        view.supports.map((s: { sha256: string }) => s.sha256),
    );
    assert.equal(manifest.revision, 3);
    assert.match(manifest.sha256, /^[a-f0-9]{64}$/);
    assert.ok(manifest.bytes > 0);
    assert.equal(data.restored, data.original);
    assert.equal(
        data.restored,
        hash(JSON.stringify(view).replace(/[<>&]/g, (c) => "\\u00" + c.charCodeAt(0).toString(16))),
    );
    assert.equal(data.invalidated, "SCOPE_DENIED");
    assert.deepEqual(data.reads, [6, 6]);
    assert.ok(data.wallUs.every((x: number) => x > 0));
});
