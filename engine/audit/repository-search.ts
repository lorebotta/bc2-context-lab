// Read only tracked src TypeScript blobs at a fixed revision. No source
// payloads or local file paths leave the in-memory host.
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cpus } from "node:os";
import { execFileSync } from "node:child_process";
import { setImmediate as tick } from "node:timers/promises";
import { PerformanceObserver } from "node:perf_hooks";
import { openContextIndex } from "../src/bc2/retrieval/hybrid-search.js";
import { safeForContext } from "../src/bc2/security/memory-policy.js";
import { summarize } from "./egress-cpu.ts";
const pin = "550c407d8d1ecce9683c0e6421f59aa0282466f8";
const tasks = [
    ["src/bc2/cognitive/byte-bpe.ts", "createByteBpeCounter", "count tokens with byte pair encoding"],
    ["src/bc2/compression/async-compaction.ts", "SummaryPool", "limit concurrency of summary jobs"],
    ["src/bc2/memory/claim-archive.ts", "retainClaimArchive", "persist history of claims"],
    ["src/bc2/retrieval/vector-index.ts", "vectorRanks", "rank candidates by vector similarity"],
    ["src/bc2/security/memory-policy.ts", "remotePolicy", "verify current remote consent"],
    ["src/request-body-budget.ts", "checkOutboundBody", "reject oversized outbound body"],
];
const hash = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
const timer = () => Number(process.hrtime.bigint() / 1000n);
const dir = process.argv[2];
const spans = join(dir, "repository.json");
const dimension = 512;
function corpus() {
    const env = { ...process.env, GIT_NO_LAZY_FETCH: "1" };
    const start = timer();
    const entries = execFileSync("git", ["ls-tree", "-r", "-l", "-z", pin, "src"], { env })
        .toString()
        .split("\0")
        .filter((line) => line.endsWith(".ts"))
        .map((line) => {
            const [meta, path] = line.split("\t");
            const [, kind, oid, size] = meta.trim().split(/\s+/);
            assert.equal(kind, "blob");
            return { oid, path, size: Number(size) };
        });
    const data = execFileSync("git", ["cat-file", "--batch"], {
        env,
        input: entries.map((e) => e.oid + "\n").join(""),
        maxBuffer: 64 * 1024 ** 2,
    });
    const gitUs = timer() - start;
    let offset = 0,
        excluded = 0;
    const records: { path: string; text: string; sha: string }[] = [];
    for (const { oid, path, size } of entries) {
        const end = data.indexOf(10, offset);
        assert.equal(data.toString("ascii", offset, end), oid + " blob " + size);
        const bytes = data.subarray(end + 1, end + 1 + size);
        offset = end + 2 + size;
        const text = bytes.toString("utf8");
        if (!Buffer.from(text).equals(bytes) || text.includes("\0") || !safeForContext(text)) {
            excluded++;
            continue;
        }
        let block = "";
        function flush() {
            if (block.trim() && safeForContext(block) && Buffer.byteLength(block) <= 4096)
                records.push({ path, text: block, sha: hash(block) });
            block = "";
        }
        for (const line of text.split(/(?<=\n)/)) {
            if (block.length + line.length > 1536) flush();
            block += line;
        }
        flush();
    }
    assert.ok(records.length <= 10000);
    const targets = tasks.map(([path, name]) => {
        const seq = records.findIndex(
            (r) => r.path === path && new RegExp("export (?:class|function) " + name + "\\b").test(r.text),
        );
        assert.ok(seq >= 0, name);
        return seq;
    });
    return { records, targets, gitUs, files: entries.length - excluded, excluded };
}
function encode(text: string) {
    const vector = new Float32Array(dimension);
    const words =
        text
            .replace(/([a-z])([A-Z])/g, "$1 $2")
            .toLowerCase()
            .match(/[a-z0-9]+/g) ?? [];
    for (const word of words) {
        let h = 2166136261;
        for (let i = 0; i < word.length; i++) h = Math.imul(h ^ word.charCodeAt(i), 16777619);
        vector[h & (dimension - 1)] = 1;
    }
    if (!words.length) vector[0] = 1;
    return vector;
}
async function collect() {
    const paired = process.argv[3] === "paired";
    const open = paired ? (await import("../dist/index.js")).openContextIndex : openContextIndex;
    const { records, targets, ...meta } = corpus();
    const scope = { principalId: "bench", scopeId: "repo", sessionId: "src", version: 1 };
    const trials = [];
    const gc: { start: number; duration: number }[] = [];
    const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) gc.push({ start: entry.startTime, duration: entry.duration });
    });
    observer.observe({ entryTypes: ["gc"] });
    for (let trial = 0; trial < (paired ? 12 : 6); trial++) {
        const k = paired ? Math.floor(trial / 2) : trial;
        const cached = paired && (trial + k) % 2 === 1;
        let reads = 0,
            embeds = 0,
            embedUs = 0,
            readUs = 0;
        const index = open({
            ...(cached ? { localLiteralCache: { maxBytes: 16777216, ttlMs: 60000 } } : {}),
            authorize: () => scope,
            async readSource(s, originRef) {
                const start = timer();
                const seq = Number(originRef.slice(1));
                const bytes = Buffer.from(records[seq - 1].text);
                reads++;
                readUs += timer() - start;
                return { ...s, originRef, seq, occurredAt: seq, visibility: "indexable", bytes };
            },
            localEmbedding: {
                modelId: "lexical",
                revision: "one",
                preprocess: "raw",
                dimension,
                minCosine: 0.01,
                async embed(texts) {
                    const start = timer();
                    const vectors = texts.map(encode);
                    embeds += texts.length;
                    embedUs += timer() - start;
                    return vectors;
                },
            },
        });
        try {
            const setup = timer();
            for (let seq = 1; seq <= records.length; seq++) {
                const v = { originRef: "x" + seq };
                const write = await index.ingest(v);
                assert.ok(write.ok && write.value.revision === seq);
                const stored = await index.vectorize(v);
                assert.ok(stored.ok && stored.value.indexed === 1);
            }
            const setupUs = timer() - setup;
            async function measure(id: number) {
                const task = id % 6;
                const query = tasks[task][id < 6 ? 1 : 2];
                const expected = records[targets[task]].sha;
                await tick();
                reads = embeds = embedUs = readUs = 0;
                const cpu = process.cpuUsage(),
                    ms = performance.now(),
                    started = timer();
                const lag = tick().then(() => timer() - started);
                const result = await index.search({ query, mode: "adaptive", limit: 20 });
                const end = timer(),
                    used = process.cpuUsage(cpu);
                const mem = process.memoryUsage();
                const lagUs = await lag;
                await tick();
                assert.ok(result.ok && !result.degraded);
                const rank = result.value.findIndex((r) => r.sha256 === expected) + 1 || null;
                const ser = timer();
                const digest = hash(JSON.stringify(result.value));
                const serializationUs = timer() - ser;
                const gcUs = Math.round(
                    gc
                        .filter((g) => g.start >= ms && g.start < ms + (end - started) / 1000)
                        .reduce((a, g) => a + g.duration * 1000, 0),
                );
                return {
                    id,
                    target: expected,
                    rank,
                    digest,
                    started,
                    end,
                    us: end - started,
                    cpuUs: used.user + used.system,
                    lagUs,
                    rss: mem.rss,
                    heap: mem.heapUsed,
                    gcUs,
                    embedUs,
                    readUs,
                    serializationUs,
                    reads,
                    embeds,
                    hits: result.value.length,
                };
            }
            const cold = await measure(k);
            const warm = [];
            for (let j = 0; j < 12; j++) warm.push(await measure((j + k * 5) % 12));
            warm.sort((a, b) => a.id - b.id);
            const stats = index.status();
            assert.ok(stats.ok);
            trials.push({ cold, warm, setupUs, ...(paired ? { cached, stats: stats.value.literalCache } : {}) });
            console.log({ k, setupUs, entries: records.length });
        } finally {
            index.close();
        }
    }
    observer.disconnect();
    if (paired) {
        const source = hash(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n"));
        writeFileSync(
            "audit/repository-cache.json",
            JSON.stringify(
                {
                    pin,
                    dimension,
                    source,
                    cpu: cpus()[0]?.model,
                    platform: process.platform,
                    node: process.version,
                    ...meta,
                    entries: records.length,
                    corpus: hash(records.map((r) => r.sha).join("")),
                    trials,
                },
                (k, v) => (k === "started" || k === "end" ? undefined : v),
                2,
            ) + "\n",
        );
        return;
    }
    writeFileSync(
        spans,
        JSON.stringify({ ...meta, entries: records.length, corpus: hash(records.map((r) => r.sha).join("")), trials }),
    );
}
function report() {
    const source = hash(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n"));
    const data = JSON.parse(readFileSync(spans, "utf8"));
    const raw = readFileSync(join(dir, "tasks.cpuprofile"));
    const p = JSON.parse(raw.toString("utf8"));
    type Interval = { started: number; end: number };
    function select(windows: Interval[]) {
        windows.sort((a, b) => a.started - b.started);
        assert.ok(windows[0].started >= p.startTime && windows.at(-1)!.end <= p.endTime);
        let t = p.startTime,
            i = 0;
        const samples = p.samples.filter((_: number, n: number) => {
            t += p.timeDeltas[n];
            while (i < windows.length && t >= windows[i].end) i++;
            return i < windows.length && t >= windows[i].started;
        });
        return summarize({
            ...p,
            startTime: 0,
            endTime: windows.reduce((sum, w) => sum + w.end - w.started, 0),
            samples,
        });
    }
    const cold = select(data.trials.map((r: { cold: Interval }) => r.cold));
    const warm = select(data.trials.flatMap((r: { warm: Interval[] }) => r.warm));
    for (const r of data.trials)
        for (const row of [r.cold, ...r.warm]) {
            delete row.started;
            delete row.end;
        }
    writeFileSync(
        "audit/repository-search.json",
        JSON.stringify(
            {
                pin,
                dimension,
                source,
                profile: hash(raw),
                cpu: cpus()[0]?.model,
                platform: process.platform,
                node: process.version,
                ...data,
                cold,
                warm,
            },
            null,
            2,
        ) + "\n",
    );
}
if (process.argv[3] === "summarize") report();
else await collect();
