// Execute from the repository root with the local preload and tsx. Git blobs
// are fixture bytes only. No project configuration or target module is loaded.
import { openRepositoryIndex, openContextIndex } from "../dist/index.js";
import { safeForContext } from "../src/bc2/security/memory-policy.ts";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, lstatSync, realpathSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import ts from "typescript";

const hash = (x) => createHash("sha256").update(x).digest("hex");
const digest = (f) => hash(readFileSync(f, "utf8").replaceAll("\r\n", "\n"));
const manifest = "audit/symbol-tasks.json";
const { pin, dev, evaluation, absent } = JSON.parse(readFileSync(manifest, "utf8"));
assert.equal(pin, "550c407d8d1ecce9683c0e6421f59aa0282466f8");
const git = (...args) => execFileSync("git", args, { env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
const files = git("ls-tree", "-r", "--name-only", pin, "src/bc2", "src/request-body-budget.ts")
    .toString()
    .trim()
    .split("\n");
assert.equal(files.length, 49);
const root = resolve(realpathSync("."), "tmp", "symbol-550c407d8");
function ensureDir(dir) {
    if (!existsSync(dir)) {
        ensureDir(dirname(dir));
        mkdirSync(dir);
    }
    assert.equal(realpathSync.native(dir), dir);
    assert.ok(lstatSync(dir).isDirectory());
}
const identities = [],
    records = [],
    sources = new Map();
for (const path of files) {
    assert.match(path, /^src\/(?:[a-z-]+\/|bc2\/)*[a-z-]+\.ts$/);
    const file = resolve(root, path);
    ensureDir(dirname(file));
    const bytes = git("show", pin + ":" + path);
    const text = bytes.toString("utf8");
    assert.ok(Buffer.from(text).equals(bytes) && safeForContext(text) && !text.includes("\0"));
    if (!existsSync(file)) writeFileSync(file, bytes, { flag: "wx" });
    assert.equal(realpathSync.native(file), file);
    assert.equal(lstatSync(file).nlink, 1);
    assert.ok(readFileSync(file).equals(bytes));
    sources.set(path, bytes);
    identities.push([path, hash(bytes)]);
    let block = "";
    function flush() {
        if (block.trim()) {
            assert.ok(safeForContext(block) && Buffer.byteLength(block) <= 4096);
            records.push({ path, text: block, sha: hash(block) });
        }
        block = "";
    }
    for (const line of text.split(/(?<=\n)/)) {
        if (block.length + line.length > 1536) flush();
        block += line;
    }
    flush();
}
const snapshot = { repoId: "fixture", commit: pin, overlayHash: hash(JSON.stringify(identities)) };
const tasks = [];
for (const group of [dev, evaluation])
    for (const field of [1, 2])
        for (const item of group) {
            const [path, name] = item;
            const pattern = new RegExp("export (?:async )?(?:class|function) " + name + "\\b");
            const targets = records.filter((r) => r.path === path && pattern.test(r.text));
            assert.equal(targets.length, 1);
            const sha = targets[0].sha;
            assert.equal(records.filter((r) => r.sha === sha).length, 1);
            const start = sources.get(path).indexOf(pattern.exec(targets[0].text)[0]);
            assert.ok(start >= 0);
            tasks.push({ path, name, sha, start, query: item[field] });
        }
for (const query of absent) tasks.push({ query });
function encode(text) {
    const v = new Float32Array(512);
    const words =
        text
            .replace(/([a-z])([A-Z])/g, "$1 $2")
            .toLowerCase()
            .match(/[a-z0-9]+/g) ?? [];
    for (const word of words) {
        let h = 2166136261;
        for (let i = 0; i < word.length; i++) h = Math.imul(h ^ word.charCodeAt(i), 16777619);
        v[h & 511] = 1;
    }
    if (!words.length) v[0] = 1;
    return v;
}
const authorize = () => ({ principalId: "bench", scopeId: "repo", sessionId: "src", version: 1 });
function checked(result) {
    if (!result.ok) throw Error(result.code);
    assert.ok(!result.degraded && !result.incomplete);
    return result.value;
}
const now = () => Number(process.hrtime.bigint() / 1000n);
const orders = ["012", "120", "201", "210", "102", "021"];
const trials = [];
for (const [k, order] of orders.entries()) {
    const arms = {},
        setup = {};
    for (const n of order) {
        const arm = ["find", "symbols", "adaptive"][Number(n)];
        const start = now();
        const adaptive = arm === "adaptive";
        const repo = adaptive
            ? openContextIndex({
                  authorize,
                  async readSource(scope, originRef) {
                      const seq = Number(originRef.slice(1));
                      return {
                          ...scope,
                          originRef,
                          seq,
                          occurredAt: seq,
                          visibility: "indexable",
                          bytes: Buffer.from(records[seq - 1].text),
                      };
                  },
                  localEmbedding: {
                      modelId: "lexical",
                      revision: "one",
                      preprocess: "raw",
                      dimension: 512,
                      minCosine: 0.01,
                      async embed(texts) {
                          return texts.map(encode);
                      },
                  },
              })
            : openRepositoryIndex({
                  authorize,
                  typescript: ts,
                  root,
                  currentSnapshot: () => snapshot,
                  allowFile: (_, f) => sources.has(f),
              });
        try {
            if (adaptive) {
                for (let i = 1; i <= records.length; i++) {
                    const event = { originRef: "x" + i };
                    checked(await repo.ingest(event));
                    assert.equal(checked(await repo.vectorize(event)).indexed, 1);
                }
                setup[arm] = { us: now() - start, blocks: records.length };
            } else {
                const result = checked(repo.refresh(files));
                assert.equal(result.parseErrors, 0);
                assert.equal(result.parsed, files.length);
                setup[arm] = { us: now() - start, ...result };
            }
            const rows = [];
            for (let i = 0; i < tasks.length; i++) {
                const id = (i + k * 7) % tasks.length;
                const { query, path, name, sha, start: offset } = tasks[id];
                const cpu = process.cpuUsage(),
                    at = now();
                const response = adaptive
                    ? await repo.search({ query, mode: "adaptive", limit: 20 })
                    : arm === "find"
                      ? repo.find({ symbol: query })
                      : repo.searchSymbols({ query });
                const us = now() - at,
                    usage = process.cpuUsage(cpu);
                const rss = process.memoryUsage.rss();
                const status = response.ok
                    ? response.degraded || response.incomplete
                        ? "incomplete"
                        : "ok"
                    : response.code;
                const hits = response.ok ? response.value : [];
                for (const hit of hits) {
                    if (adaptive) assert.ok(records.some((row) => row.sha === hit.sha256));
                    else assert.equal(hit.sha256, hash(sources.get(hit.path).subarray(hit.startByte, hit.endByte)));
                }
                const rank =
                    hits.findIndex((hit) =>
                        adaptive
                            ? hit.sha256 === sha
                            : hit.path === path && hit.name === name && hit.startByte === offset,
                    ) + 1 || null;
                rows.push({
                    id,
                    status,
                    rank,
                    hits: hits.length,
                    digest: hash(JSON.stringify(hits)),
                    us,
                    cpuUs: usage.user + usage.system,
                    rss,
                });
            }
            arms[arm] = rows;
        } finally {
            repo.close();
        }
    }
    trials.push({ setup, arms });
}
const report = {
    generator: digest(new URL(import.meta.url)),
    manifest: digest(manifest),
    pin,
    node: process.version,
    ts: ts.version,
    files: files.length,
    corpus: snapshot.overlayHash,
    trials,
};
writeFileSync(process.argv[2] ?? "audit/symbol-quality.json", JSON.stringify(report) + "\n", { flag: "wx" });
console.log(files.length, records.length, trials.length, trials[0].setup);
