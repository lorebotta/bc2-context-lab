// Standalone synthetic scoring only. No private index, credentials or model.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { PerformanceObserver } from "node:perf_hooks";
import { setImmediate as tick } from "node:timers/promises";
import { once } from "node:events";
import { isMainThread, Worker, workerData, parentPort } from "node:worker_threads";

const seed = 0xbc2026,
    dimension = 64;
const clock = () => Number(process.hrtime.bigint() / 1000n);
type Top = [number, number][];
function score(values: Float32Array, q: Float32Array) {
    const best: Top = [];
    for (let i = 0; i < values.length / dimension; i++) {
        const offset = i * dimension;
        let s = 0;
        for (let j = 0; j < dimension; j++) s += values[offset + j] * q[j];
        if (s < 0.01) continue;
        let p = best.length;
        while (p > 0 && s > best[p - 1][1]) p--;
        if (p < 50) {
            best.splice(p, 0, [i, s]);
            if (best.length > 50) best.pop();
        }
    }
    return best;
}
const gc: { ms: number; duration: number }[] = [];
async function measure(work: () => Top | Promise<Top>) {
    await tick();
    const before = process.cpuUsage();
    const ms = performance.now(),
        started = clock();
    const next = tick().then(() => clock() - started);
    const top = await work();
    const us = clock() - started;
    const used = process.cpuUsage(before),
        mem = process.memoryUsage();
    const lagUs = await next;
    await tick();
    const gcUs = Math.round(
        gc.filter((g) => g.ms >= ms && g.ms < ms + us / 1000).reduce((a, g) => a + g.duration * 1000, 0),
    );
    return { us, cpuUs: used.user + used.system, lagUs, rss: mem.rss, heap: mem.heapUsed, gcUs, top };
}
type Trial = Awaited<ReturnType<typeof measure>>;
async function run(n: number) {
    const t0 = clock();
    const bytes = n * dimension * 4;
    const buffer = new SharedArrayBuffer(bytes);
    const values = new Float32Array(buffer);
    let state = seed;
    for (let i = 0; i < values.length; i++) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        values[i] = state < 0 ? -0.125 : 0.125;
    }
    const generationUs = clock() - t0;
    const loadStart = clock();
    const db = new DatabaseSync(":memory:");
    try {
        const cols = Array.from({ length: dimension }, (_, j) => "v" + j);
        db.exec(
            "PRAGMA temp_store=MEMORY;CREATE TABLE points(" +
                cols.map((c) => c + " REAL NOT NULL").join(",") +
                ") STRICT;BEGIN",
        );
        const add = db.prepare("INSERT INTO points VALUES(" + cols.map(() => "?").join(",") + ")");
        const row = Array(dimension).fill(0);
        for (let i = 0; i < n; i++) {
            for (let j = 0; j < dimension; j++) row[j] = values[i * dimension + j];
            add.run(...row);
        }
        db.exec("COMMIT");
        const sqlLoadUs = clock() - loadStart;
        const rounds = [];
        const arms = ["direct", "worker", "sql"] as const;
        for (let i = 0; i < 6; i++) {
            const query = Math.floor((n * (i + 1)) / 7);
            const q = values.slice(query * dimension, (query + 1) * dimension);
            const pair = {} as Record<(typeof arms)[number], { cold: Trial; warm: Trial }>;
            for (let k = 0; k < 3; k++) {
                const mode = arms[(i + (i < 3 ? k : 3 - k)) % 3];
                let thread: Worker | undefined;
                let stmt: ReturnType<typeof db.prepare> | undefined;
                function execute(): Top | Promise<Top> {
                    if (mode === "direct") return score(values, q);
                    if (mode === "worker") {
                        thread ??= new Worker(new URL(import.meta.url), { workerData: buffer });
                        const answer = once(thread, "message", { signal: AbortSignal.timeout(10000) });
                        thread.postMessage(q);
                        return answer.then(([top]) => top);
                    }
                    // ±1/8 components let SQLite use signed sums and one
                    // final scaling, with no user functions or JS callbacks.
                    if (!stmt) {
                        const sum = cols.map((c, j) => (q[j] < 0 ? "-" : "+") + c).join("");
                        stmt = db.prepare(
                            "SELECT rowid-1 AS id,(" + sum + ")*0.125 AS s FROM points ORDER BY s DESC,rowid LIMIT 50",
                        );
                    }
                    return stmt
                        .all()
                        .filter((r) => Number(r.s) >= 0.01)
                        .map((r) => [Number(r.id), Number(r.s)]);
                }
                try {
                    const cold = await measure(execute),
                        warm = await measure(execute);
                    assert.deepEqual(cold.top, warm.top);
                    pair[mode] = { cold, warm };
                } finally {
                    await thread?.terminate();
                }
            }
            assert.deepEqual(pair.direct.cold.top, pair.sql.cold.top);
            assert.deepEqual(pair.direct.cold.top, pair.worker.cold.top);
            rounds.push({ query, ...pair });
        }
        console.log({ n, generationUs, sqlLoadUs });
        return { n, bytes, generationUs, sqlLoadUs, rounds };
    } finally {
        db.close();
    }
}

if (isMainThread) {
    const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) gc.push({ ms: entry.startTime, duration: entry.duration });
    });
    observer.observe({ entryTypes: ["gc"] });
    try {
        const runs = [];
        for (const n of [10000, 100000, 1000000]) runs.push(await run(n));
        const source = createHash("sha256")
            .update(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n"))
            .digest("hex");
        writeFileSync(
            "audit/score-batch.json",
            JSON.stringify({
                seed,
                dimension,
                node: process.version,
                cpu: cpus()[0]?.model,
                platform: process.platform,
                sqlite: process.versions.sqlite,
                source,
                runs,
            }) + "\n",
        );
    } finally {
        observer.disconnect();
    }
} else {
    const values = new Float32Array(workerData);
    parentPort!.on("message", (query: Float32Array) => parentPort!.postMessage(score(values, query)));
}
