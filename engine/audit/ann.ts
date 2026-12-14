// Paired vector channel benchmark only. No source fetch or model timing.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { openSqliteDatabase } from "../src/storage/driver.js";
import { append, initialize, verified, sourceChunks } from "../src/bc2/memory/episodic.js";
import { storeVectors, vectorRanks, invalidateVectors } from "../src/bc2/retrieval/vector-index.js";
const seed = 0xbc2026;
const n = 10000,
    dimension = 384,
    repeats = 5;
const scope = Object.freeze({ principalId: "bench", scopeId: "p", sessionId: "s", version: 1 });
const model = { modelId: "fixture", revision: "one", preprocess: "raw", dimension, minCosine: 0.01 };
const paths = ["audit/ann.ts", "src/bc2/retrieval/vector-index.ts", "src/bc2/retrieval/binary-ann.ts"];
const checksums = Object.fromEntries(
    paths.map((path) => [
        path,
        createHash("sha256").update(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).digest("hex"),
    ]),
);
type Family = "isotropic" | "clustered" | "skewed";
function run(family: Family) {
    let state = seed;
    function random() {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) / 4294967296;
    }
    function gaussian() {
        return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
    }
    const centers = Array.from({ length: 100 }, () => Float32Array.from({ length: dimension }, gaussian));
    function sample(i: number) {
        const v = new Float32Array(dimension);
        let norm = 0;
        for (let j = 0; j < dimension; j++) {
            const x = gaussian();
            v[j] = family === "clustered" ? x + centers[i % 100][j] * 0.55 : family === "skewed" && j < 8 ? x * 30 : x;
            norm += v[j] * v[j];
        }
        const scale = 1 / Math.sqrt(norm);
        for (let j = 0; j < dimension; j++) v[j] *= scale;
        return v;
    }
    const { db } = openSqliteDatabase(":memory:");
    try {
        initialize(db, scope);
        const ids = new Map<string, number>();
        const start = performance.now();
        for (let seq = 1; seq <= n; seq++) {
            const originRef = "m" + seq;
            append(
                db,
                scope,
                verified(scope, originRef, {
                    ...scope,
                    originRef,
                    seq,
                    occurredAt: seq,
                    visibility: "indexable",
                    bytes: Buffer.from("entry " + seq),
                }),
                seq - 1,
            );
            const rows = sourceChunks(db, scope, originRef);
            assert.equal(storeVectors(db, scope, model, rows, [sample(seq)]).indexed, 1);
            ids.set(rows[0].ref, seq);
        }
        const setupMs = performance.now() - start;
        const cases = Array.from({ length: 32 }, (_, i) => sample(i));
        const exact = "exact",
            binary = "binary";
        function measure(search: "binary" | "exact", q: Float32Array) {
            let incomplete = false;
            const start = performance.now();
            const ranks = vectorRanks(
                db,
                scope,
                { ...model, search },
                q,
                () => {},
                () => {
                    incomplete = true;
                },
            );
            const ms = performance.now() - start;
            assert.equal(ranks.length, 50);
            const top = ranks.slice(0, 20).map((id) => {
                const seq = ids.get(id);
                assert.ok(seq);
                return seq;
            });
            return { top, ms, incomplete };
        }
        const cold = { exact: [] as number[], binary: [] as number[] };
        for (let k = 0; k < repeats; k++)
            for (const search of k % 2 ? ([binary, exact] as const) : ([exact, binary] as const)) {
                invalidateVectors(db);
                cold[search].push(measure(search, cases[0]).ms);
            }
        const queries = cases.map((q, i) => {
            const exactMs = [],
                binaryMs = [];
            let oracle: number[] = [],
                approx: number[] = [];
            for (let k = 0; k < repeats; k++) {
                const flip = (i + k) % 2;
                const a = measure(flip ? binary : exact, q),
                    b = measure(flip ? exact : binary, q);
                const [x, y] = flip ? [b, a] : [a, b];
                assert.ok(!x.incomplete && y.incomplete);
                if (k === 0) {
                    oracle = x.top;
                    approx = y.top;
                }
                assert.deepEqual(x.top, oracle);
                assert.deepEqual(y.top, approx);
                exactMs.push(x.ms);
                binaryMs.push(y.ms);
            }
            return { oracle, approx, exactMs, binaryMs };
        });
        const matched = queries.reduce((sum, x) => sum + x.approx.filter((i) => x.oracle.includes(i)).length, 0);
        const percentiles = (times: number[]) => {
            times.sort((a, b) => a - b);
            return [50, 95, 99].map((p) => times[Math.ceil((times.length * p) / 100) - 1]);
        };
        const summary = {
            family,
            matched,
            total: queries.length * 20,
            exact: percentiles(queries.flatMap((x) => x.exactMs)),
            binary: percentiles(queries.flatMap((x) => x.binaryMs)),
            coldExact: percentiles([...cold.exact]),
            coldBinary: percentiles([...cold.binary]),
        };
        console.log(summary);
        return { summary, setupMs, cold, queries };
    } finally {
        invalidateVectors(db);
        db.close();
    }
}
const samples = [run("isotropic"), run("clustered"), run("skewed")];
const report = {
    seed,
    n,
    dimension,
    repeats,
    checksums,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model,
    maxRSSKiB: process.resourceUsage().maxRSS,
    signatureBytes: n * Math.ceil(dimension / 8),
    samples,
};
writeFileSync("audit/ann.json", JSON.stringify(report, null, 2) + "\n");
