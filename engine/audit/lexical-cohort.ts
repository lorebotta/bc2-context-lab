// Local diagnostic cohort, not a held-out evaluation or a product benchmark.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { openContextIndex } from "../src/bc2/retrieval/hybrid-search.js";

const sources = [
    "JWT authentication middleware",
    "SQLite WAL contention",
    "race condition",
    "user authorization",
    "错误处理模块",
    "parse::Item",
    "parse Item",
    "config_loader.ts",
    "config loader ts",
    "funzione di normalizzazione",
    "Database connection timeout",
    "gestione degli accessi",
    "部署手順書",
    "HTTP 429",
];
const cases: [string, number | null][] = [
    ["JWT authentication middleware", 1],
    ["SQLite WAL contention", 2],
    ["race condition", 3],
    ["user authorization", 4],
    ["come viene verificata l'identità", 1],
    ["perché il database si blocca", 2],
    ["problema di concorrenza", 3],
    ["controllo dei permessi", 4],
    ["处理", 5],
    ["parse::Item", 6],
    ["parse Item", 7],
    ["config_loader.ts", 8],
    ["config loader ts", 9],
    ["normalizzazione", 10],
    ["database connection timeout", 11],
    ["gestione degli accessi", 12],
    ["手順", 13],
    ["HTTP 429", 14],
    ["SQLite WAL contetion", 2],
    ["parse::item", null],
    ["config.loader.ts", null],
    ["causa sconosciuta", null],
    ["noSuchSymbol()", null],
    ["未登録", null],
    ["HTTP 529", null],
    ['" OR JWT', null],
];
const hash = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
const inputs = [
    "src/bc2/retrieval/rank-fusion.ts",
    "src/bc2/retrieval/lexical-fallback.ts",
    "src/bc2/retrieval/hybrid-search.ts",
    "src/bc2/memory/episodic.ts",
    "src/bc2/security/scope-isolation.ts",
    "src/bc2/security/memory-policy.ts",
    "audit/lexical-cohort.ts",
];
const checksums = Object.fromEntries(
    inputs.map((path) => [path, hash(readFileSync(path, "utf8").replaceAll("\r\n", "\n"))]),
);
const scope = { principalId: "bench", scopeId: "local", sessionId: "lexical", version: 1 };
const corpus = Array.from({ length: 10000 }, (_, i) =>
    Buffer.from(sources[i] ?? "Synthetic unrelated entry " + (i + 1) + " " + hash(String(i))),
);
const byHash = new Map(corpus.map((bytes, i) => [hash(bytes), i + 1]));
const localTypos = process.argv.includes("--typos");
const index = openContextIndex({
    localTypos,
    authorize: () => scope,
    async readSource(s, originRef) {
        const seq = Number(originRef.slice(1));
        return { ...s, originRef, seq, occurredAt: seq, visibility: "indexable", bytes: corpus[seq - 1] };
    },
});
const elapsed = performance.now();
try {
    for (let i = 1; i <= corpus.length; i++) {
        const result = await index.ingest({ originRef: "m" + i });
        assert.deepEqual(result, { ok: true, value: { revision: i } });
    }
    const ingestMs = performance.now() - elapsed;
    const modes = ["phrase", "adaptive"] as const;
    const results = [];
    for (let trial = 0; trial < 5; trial++) {
        for (const [id, [query, gold]] of cases.entries()) {
            for (const mode of (id + trial) % 2 ? [...modes].reverse() : modes) {
                const start = performance.now();
                const result = await index.search({ query, mode });
                const ms = performance.now() - start;
                const ids = result.ok
                    ? result.value.map((hit) => {
                          const n = byHash.get(hit.sha256);
                          assert.ok(n);
                          return n;
                      })
                    : [];
                results.push({ trial, mode, id, gold, ids, outcome: result.ok ? "OK" : result.code, ms });
            }
        }
    }
    const summary = modes.map((mode) => {
        const rows = results.filter((row) => row.mode === mode);
        const gold = rows.filter((r) => r.gold !== null);
        const empty = rows.filter((r) => r.gold === null);
        const ranks = gold.map((r) => r.ids.indexOf(r.gold!) + 1);
        const times = rows.map((r) => r.ms).sort((a, b) => a - b);
        const q = (p: number) => times[Math.ceil(p * times.length) - 1];
        const found = ranks.filter(Boolean).length;
        return {
            mode,
            searches: rows.length,
            gold: gold.length,
            negative: empty.length,
            found,
            recall20: found / gold.length,
            precision: found / rows.reduce((n, r) => n + r.ids.length, 0),
            mrr: ranks.reduce((a, r) => a + (r ? 1 / r : 0), 0) / gold.length,
            ndcg20: ranks.reduce((a, r) => a + (r ? 1 / Math.log2(1 + r) : 0), 0) / gold.length,
            abstained: empty.filter((r) => r.outcome === "NO_MATCH").length,
            errors: rows.filter((r) => r.outcome !== "NO_MATCH" && r.outcome !== "OK").length,
            p50: q(0.5),
            p95: q(0.95),
            p99: q(0.99),
        };
    });
    const report = {
        localTypos,
        checksums,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpu: cpus()[0]?.model,
        entries: corpus.length,
        bytes: corpus.reduce((n, b) => n + b.length, 0),
        ingestMs,
        maxRSSKiB: process.resourceUsage().maxRSS,
        summary,
        results,
    };
    writeFileSync(
        localTypos ? "audit/lexical-typos.json" : "audit/lexical-control.json",
        JSON.stringify(report, null, 2) + "\n",
    );
    console.log({ summary, ingestMs, maxRSSKiB: report.maxRSSKiB });
} finally {
    index.close();
}
