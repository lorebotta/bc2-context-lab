// Development comparison. Keep the historical 26 cases separate from the
// keyword-order examples introduced alongside this algorithm.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { openContextIndex } from "../src/bc2/retrieval/hybrid-search.js";
import { compareContextRuns } from "../src/bc2/evaluation/ablation.js";

const extra: [string, number | null][] = [
    ["middleware authentication", 1],
    ["JWT middleware", 1],
    ["contention SQLite", 2],
    ["condition race", 3],
    ["authorization user", 4],
    ["timeout connection database", 11],
    ["accessi gestione", 12],
    ["gestione normalizzazione", null],
    ["SQLite authorization", null],
    ["database Middleware", null],
    ["condition Condition", null],
    ["connection.timeout", null],
    ["user auth", null],
    ["item::parse", null],
];
const hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
const source = (p: string) => readFileSync(p, "utf8").replaceAll("\r\n", "\n");
const base = JSON.parse(source("audit/lexical-typos.json"));
const files = [...Object.keys(base.checksums), "audit/proximity-cohort.ts", "src/bc2/evaluation/ablation.ts", "src/bc2/evaluation/metrics.ts"];
const checksums = Object.fromEntries(files.map(p => [p, hash(source(p))]));
const reference = "audit/lexical-cohort.ts";
assert.equal(checksums[reference], base.checksums[reference]);
// Read the original arrays as data. The query containing a double quote
// uses a single-quoted literal. Never evaluate fixture code.
function array(name: string) {
    const text = source(reference).split("const " + name)[1].split(" = [\n")[1].split("\n];")[0];
    const json = text.replace(/\['([^'\\\n]*)',/g, (_, s) => "[" + JSON.stringify(s) + ",");
    return JSON.parse("[" + json.trimEnd().replace(/,$/, "") + "]");
}
const sources: string[] = array("sources");
const original: [string, number | null][] = array("cases:");
assert.equal(original.length, 26);
const cases = [...original, ...extra];
const corpus = Array.from({ length: 10000 }, (_, i) =>
    Buffer.from(sources[i] ?? "Synthetic unrelated entry " + (i + 1) + " " + hash(String(i))),
);
const ids = new Map(corpus.map((b, i) => [hash(b), i + 1]));
const seed = 41;
const environment = {
    node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model,
    corpus: hash(JSON.stringify([...ids.keys()])), entries: corpus.length, seed,
    checksums, parallel: 1, provider: "none", localTypos: true, mode: "adaptive",
};
const conditions = hash(JSON.stringify(environment));
const scope = { principalId: "bench", scopeId: "local", sessionId: "lexical", version: 1 };
const cpu = process.cpuUsage();
const started = performance.now();
const indexes = [false, true].map(localProximity => openContextIndex({
    localProximity, localTypos: true, authorize: () => scope,
    async readSource(s, originRef) {
        const seq = Number(originRef.slice(1));
        return { ...s, originRef, seq, occurredAt: seq, visibility: "indexable", bytes: corpus[seq - 1] };
    },
}));
type Row = { arm: number; trial: number; id: number; ids: number[]; outcome: string; us: number };
const raw: Row[] = [];
function summary(start: number, end: number) {
    const subset = cases.slice(start, end).map(([query, gold], j) => ({ id: start + j, caseId: hash(query), gold }));
    const arms = indexes.map((_, arm) => {
        const rows = subset.map(({ id, caseId, gold }) => {
            const attempts = raw.filter(row => row.arm === arm && row.id === id);
            assert.equal(attempts.length, 5);
            const first = attempts[0];
            assert.ok(attempts.every(r => r.outcome === first.outcome && String(r.ids) === String(first.ids)));
            const ok = gold === null ? first.outcome === "NO_MATCH" : first.ids.includes(gold);
            const outcome = first.outcome !== "NO_MATCH" && first.outcome !== "OK" ? "error" : ok ? "success" : "incorrect";
            return { caseId, outcome, wallUs: attempts.reduce((a, r) => a + r.us, 0), costMicroUsd: 0 } as const;
        });
        return { rows, conditions, treatment: hash(String(arm)), seed };
    });
    const details = indexes.map((_, arm) => {
        const all = raw.filter(r => r.arm === arm && r.id >= start && r.id < end);
        const first = all.filter(r => !r.trial);
        const positive = first.filter(r => cases[r.id][1] !== null);
        const ranks = positive.map(r => r.ids.indexOf(cases[r.id][1]!) + 1);
        const found = ranks.filter(Boolean).length;
        const sorted = all.map(r => r.us).sort((a,b) => a - b);
        const q = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
        const returned = first.reduce((a,r) => a + r.ids.length, 0);
        return {
            arm, found, positives: positive.length, recall20: found / positive.length,
            abstained: first.filter(r => cases[r.id][1] === null && r.outcome === "NO_MATCH").length,
            negatives: first.length - positive.length, precision: returned ? found / returned : null,
            mrr: ranks.reduce((a,r) => a + (r ? 1/r : 0), 0) / positive.length,
            ndcg20: ranks.reduce((a,r) => a + (r ? 1/Math.log2(1+r) : 0), 0) / positive.length,
            p50Us: q(.50), p95Us: q(.95), p99Us: q(.99),
        };
    });
    return { details, comparison: compareContextRuns({ cases: subset.map(c => c.caseId), baseline: arms[0], variant: arms[1] }) };
}

try {
    for (let seq = 1; seq <= corpus.length; seq++) for (const index of indexes) {
        const result = await index.ingest({ originRef: "m" + seq });
        assert.ok(result.ok && result.value.revision === seq);
    }
    const ingestMs = performance.now() - started;
    for (let trial = 0; trial < 5; trial++) for (const [id, [query]] of cases.entries()) {
        for (const arm of (trial + id + seed) % 2 ? [1, 0] : [0, 1]) {
            const t = performance.now();
            const r = await indexes[arm].search({ query, mode: "adaptive" });
            const us = Math.round((performance.now() - t) * 1000);
            const found = r.ok ? r.value.map(hit => {
                const seq = ids.get(hit.sha256);
                assert.ok(seq);
                if (hit.approximate) {
                    const { startByte, endByte } = hit.approximate;
                    const words = corpus[seq-1].subarray(startByte, endByte).toString().toLowerCase().split(" ");
                    if (id >= original.length) assert.ok(query.toLowerCase().split(" ").every(w => words.includes(w)));
                }
                return seq;
            }) : [];
            raw.push({ arm, trial, id, ids: found, outcome: r.ok ? "OK" : r.code, us });
        }
    }
    const report = {
        environment, ingestMs, cpuUs: process.cpuUsage(cpu), maxRSSKiB: process.resourceUsage().maxRSS,
        historical: summary(0, original.length), extension: summary(original.length, cases.length), raw,
    };
    writeFileSync("audit/proximity-cohort.json", JSON.stringify(report) + "\n");
    console.log(JSON.stringify([report.historical.details, report.extension.details]));
} finally {
    for (const index of indexes) index.close();
}
