// Isolate actual cold/hot search samples from fixture generation and ingestion.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { PerformanceObserver } from "node:perf_hooks";
import { setImmediate as tick } from "node:timers/promises";
import { openContextIndex } from "../src/bc2/retrieval/hybrid-search.js";
import { summarize } from "./egress-cpu.ts";

const directory = process.argv[2];
const spansPath = join(directory, "segments.json");
const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
const us = () => Number(process.hrtime.bigint() / 1000n);
const dimension = 384;
function vector(text: string) {
    const data = Buffer.from(sha(text), "hex");
    return Float32Array.from({ length: dimension }, (_, i) => data[i % 32] - 127.5);
}
async function collect() {
    let reads = 0,
        embeds = 0;
    const scope = { principalId: "bench", scopeId: "project", sessionId: "session", version: 1 };
    const index = openContextIndex({
        authorize: () => scope,
        async readSource(s, originRef) {
            reads++;
            const seq = Number(originRef.slice(1));
            return {
                ...s,
                originRef,
                seq,
                occurredAt: seq,
                visibility: "indexable",
                bytes: Buffer.from("entry " + seq),
            };
        },
        localEmbedding: {
            modelId: "fixture",
            revision: "one",
            preprocess: "raw",
            dimension,
            minCosine: 0.98,
            async embed(texts) {
                embeds++;
                return texts.map(vector);
            },
        },
    });
    const gc: { start: number; duration: number }[] = [];
    const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) gc.push({ start: entry.startTime, duration: entry.duration });
    });
    observer.observe({ entryTypes: ["gc"] });
    const rows = [];
    const query = "entry 5000";
    async function measure() {
        reads = 0;
        embeds = 0;
        const before = process.cpuUsage();
        const ms = performance.now();
        const started = us();
        const pending = tick().then(() => us() - started);
        const result = await index.search({ query, mode: "adaptive", limit: 1 });
        const end = us();
        const cpu = process.cpuUsage(before);
        const mem = process.memoryUsage();
        const lagUs = await pending;
        assert.ok(result.ok && !result.degraded && !result.incomplete);
        assert.equal(result.value.length, 1);
        assert.equal(result.value[0].sha256, sha(query));
        return {
            started,
            end,
            ms,
            us: end - started,
            lagUs,
            cpuUs: cpu.user + cpu.system,
            heap: mem.heapUsed,
            rss: mem.rss,
            reads,
            embeds,
            digest: sha(JSON.stringify(result.value)),
        };
    }
    try {
        for (let i = 1; i <= 10000; i++) {
            const item = { originRef: "m" + i };
            const written = await index.ingest(item);
            assert.ok(written.ok && written.value.revision === i);
            const saved = await index.vectorize(item);
            assert.ok(saved.ok && saved.value.indexed === 1);
            if (i < 9996) continue;
            await tick();
            const cold = await measure();
            const warm = [];
            for (let j = 0; j < 64; j++) warm.push(await measure());
            rows.push({ entries: i, cold, warm });
        }
        await tick();
        await tick();
        for (const { cold, warm } of rows)
            for (const trial of [cold, ...warm]) {
                const gcUs = gc
                    .filter((g) => g.start >= trial.ms && g.start < trial.ms + trial.us / 1000)
                    .reduce((a, g) => a + g.duration * 1000, 0);
                Object.assign(trial, { gcUs: Math.round(gcUs) });
            }
        writeFileSync(spansPath, JSON.stringify(rows));
    } finally {
        observer.disconnect();
        index.close();
    }
}

function report() {
    const raw = readFileSync(join(directory, "search.cpuprofile"));
    const profile = JSON.parse(raw.toString("utf8"));
    const rows = JSON.parse(readFileSync(spansPath, "utf8"));
    assert.equal(profile.samples.length, profile.timeDeltas.length);
    type Window = { started: number; end: number };
    function select(windows: Window[]) {
        let t = profile.startTime;
        let i = 0;
        assert.ok(t <= windows[0].started && profile.endTime >= windows.at(-1)!.end);
        const samples = profile.samples.filter((_: number, n: number) => {
            t += profile.timeDeltas[n];
            while (i < windows.length && t >= windows[i].end) i++;
            return i < windows.length && t >= windows[i].started;
        });
        return summarize({
            ...profile,
            startTime: 0,
            endTime: windows.reduce((sum, w) => sum + w.end - w.started, 0),
            samples,
        });
    }
    const checksums = Object.fromEntries(
        [
            "audit/vector-profile.ts",
            "audit/egress-cpu.ts",
            "src/bc2/retrieval/hybrid-search.ts",
            "src/bc2/retrieval/vector-index.ts",
            "src/bc2/memory/episodic.ts",
        ].map((path) => [path, sha(readFileSync(path, "utf8").replaceAll("\r\n", "\n"))]),
    );
    const out = {
        node: process.version,
        cpu: cpus()[0]?.model,
        platform: process.platform,
        dimension,
        checksums,
        profileSha256: sha(raw),
        samples: profile.samples.length,
        cold: select(rows.map((r: { cold: Window }) => r.cold)),
        warm: select(rows.flatMap((r: { warm: Window[] }) => r.warm)),
        rows,
    };
    for (const trial of rows.flatMap((r: { warm: Window[]; cold: Window }) => [r.cold, ...r.warm])) {
        delete trial.started;
        delete trial.end;
        delete trial.ms;
    }
    writeFileSync("audit/vector-profile.json", JSON.stringify(out, null, 2) + "\n");
}
if (process.argv[3] === "summarize") report();
else await collect();
