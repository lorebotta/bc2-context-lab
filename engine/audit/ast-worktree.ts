import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, lstatSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import ts from "typescript";
import { openRepositoryIndex } from "../src/bc2/code-intelligence/repository-map.js";
const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } }).trim();
const root = realpathSync(process.cwd());
const files = git("ls-files", "--", "src/bc2/retrieval").split("\n");
const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
function manifest() {
    const items = files.map((path) => {
        assert.match(path, /^src\/bc2\/retrieval\/[a-z-]+\.ts$/);
        const absolute = resolve(root, path);
        assert.equal(realpathSync.native(absolute), absolute);
        const info = lstatSync(absolute);
        assert.ok(info.isFile() && info.nlink === 1 && info.size < 131072);
        return [path, hash(readFileSync(path))];
    });
    return { commit: git("rev-parse", "HEAD"), repoId: "bc2", overlayHash: hash(JSON.stringify(items)) };
}
const snapshot = manifest();
const repo = openRepositoryIndex({
    root,
    typescript: ts,
    authorize: () => ({ principalId: "audit", scopeId: "fork", sessionId: "local", version: 1 }),
    currentSnapshot: () => snapshot,
    allowFile: (_scope, path) => files.includes(path),
});
function ok<T>(r: { ok: true; value: T } | { ok: false; code: string }) {
    if (!r.ok) assert.fail(r.code);
    return r.value;
}
try {
    const refresh = [];
    for (let i = 0; i < 6; i++) {
        const start = performance.now();
        const summary = ok(repo.refresh(files));
        refresh.push({ ...summary, ms: performance.now() - start });
        assert.equal(summary.parsed, i ? 0 : files.length);
        assert.equal(summary.parseErrors, 0);
    }
    const evidence = [];
    for (const symbol of ["fuseRanks", "localEncoder", "inferencePool", "localReranker"]) {
        const [hit] = ok(repo.find({ symbol }));
        const { hits } = ok(repo.trace({ ref: hit.ref, direction: "callers" }));
        const caller = hits.find((x) => x.depth === 1 && x.evidence.path === "src/bc2/retrieval/hybrid-search.ts");
        assert.ok(caller, symbol);
        const pages = [];
        let cursor: number | undefined;
        for (let page = 0; page < 9; page++) {
            const part = ok(repo.load({ ref: caller.evidence.ref, cursor }));
            assert.equal(hash(part.bytes), part.range.sha256);
            assert.ok(part.bytes.length <= 16384);
            pages.push(part.bytes);
            if (part.nextByte === null) break;
            cursor = part.nextByte;
        }
        const source = Buffer.concat(pages);
        assert.equal(hash(source), caller.evidence.sha256);
        assert.ok(
            Buffer.from(source)
                .toString()
                .includes(symbol + "("),
            symbol,
        );
        evidence.push({
            symbol,
            pages: pages.length,
            caller: caller.evidence.name,
            ref: caller.evidence.ref,
            sha256: caller.evidence.sha256,
            startByte: caller.evidence.startByte,
            endByte: caller.evidence.endByte,
            citation: caller.evidence.citation,
        });
    }
    assert.deepEqual(manifest(), snapshot);
    const report = { snapshot, node: process.version, ts: ts.version, files, refresh, evidence };
    writeFileSync("audit/ast-worktree.json", JSON.stringify(report, null, 2) + "\n");
    console.log(
        refresh,
        evidence.map((hit) => [hit.symbol, hit.caller]),
    );
} finally {
    repo.close();
}
