// Local contention only. Hold both summary slots until the same ten
// sessions have queued, then measure from release to each start and finish.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, cpus } from "node:os";
import { join, dirname, basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createContextOrchestrator, openContextIndex } from "../src/index.js";
import { summaryPool } from "../src/bc2/compression/async-compaction.js";
import { underPreflightBudget } from "../src/bc2/wire-budget.js";
import { createSummaryHttpCandidate } from "../src/external-summary-http.js";
import { withFetchTransport } from "../src/fetch-transport.js";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const root = realpathSync(tmpdir());
const endpoint = "http://127.0.0.1:9/v1/chat/completions";
const serviceMs = 15;
function ok<T>(out: { ok: true; value: T } | { ok: false; code: string }) {
    if (!out.ok) assert.fail(out.code);
    return out.value;
}
const texts = [Buffer.from("first " + "fact ".repeat(480)), Buffer.from("other " + "detail ".repeat(350))];
async function trial(priority: boolean) {
    const app = createContextOrchestrator(
        [
            {
                endpoint,
                model: "fixture",
                wire: "openai",
                revision: "bytes",
                window: 8192,
                maxOutput: 2048,
                maxInput: 7600,
                margin: 128,
                count: (body) => ({ upper: Buffer.byteLength(body) }),
            },
        ],
        { prioritizePreflight: priority },
    );
    const ctrl = new AbortController();
    const { signal } = ctrl;
    const indexes: ReturnType<typeof openContextIndex>[] = [];
    const dirs: string[] = [];
    const releases: (() => void)[] = [];
    const pending: Promise<void>[] = [];
    let failed: unknown;
    function enqueue(job: Promise<void>) {
        pending.push(job);
        job.catch((error) => { failed = error; });
    }
    const started = new Map<string, number>();
    const finished: { id: string; startUs: number; endUs: number; digest: string }[] = [];
    let peak = 0,
        active = 0,
        verified = 0,
        start = 0;
    const now = () => Math.round(1000 * (performance.now() - start));
    async function service(id: string) {
        assert.ok(start && !started.has(id));
        started.set(id, now());
        peak = Math.max(peak, ++active);
        try {
            await delay(serviceMs, undefined, { signal });
        } finally {
            active--;
        }
    }
    function finish(id: string, digest: string) {
        const endUs = now();
        assert.ok(started.has(id));
        finished.push({ id, startUs: started.get(id)!, endUs, digest });
    }
    async function waitForJobs(n: number) {
        const end = performance.now() + 800;
        while (app.summaryStats.jobs < n && performance.now() < end && !failed) await delay(1);
        if (failed) throw failed;
        assert.equal(app.summaryStats.jobs, n);
    }
    try {
        for (let i = 0; i < 6; i++) {
            const id = "b" + i;
            const privateDirectory = mkdtempSync(join(root, "bc2-priority-"));
            dirs.push(privateDirectory);
            const index = openContextIndex(
                {
                    authorize: () => ({ principalId: "p", scopeId: "demo", sessionId: id, version: 1 }),
                    async readSource(s, originRef) {
                        const seq = Number(originRef.slice(1));
                        return {
                            ...s,
                            originRef,
                            seq,
                            occurredAt: seq,
                            visibility: "indexable",
                            bytes: texts[seq - 1],
                        };
                    },
                    localTokenizer: {
                        revision: "bytes",
                        count: (text) => ({ upper: Buffer.byteLength(text), revision: "bytes" }),
                    },
                    localCompaction: {
                        modelId: "synthetic",
                        promptVersion: "v1",
                        isSealed: (_, events, rev) => rev === 2 && events.length === 2,
                        async select(payload) {
                            await service(id);
                            return JSON.stringify(
                                JSON.parse(payload).entries.map(({ ref }: { ref: string }) => ({
                                    kind: "fact",
                                    ref,
                                    startByte: 0,
                                    endByte: 5,
                                })),
                            );
                        },
                    },
                },
                { privateDirectory },
            );
            indexes.push(index);
            for (const originRef of ["m1", "m2"]) ok(await index.ingest({ originRef }));
            assert.equal(ok(await index.scheduleCompaction({ events: ["m1", "m2"], revision: 2 })).state, "pending");
        }
        for (const session of ["hold-a", "hold-b"]) {
            const release = await summaryPool.acquire(
                { id: "hold", session, scope: "barrier", tokens: 1, bytes: 1 },
                signal,
            );
            assert.ok(release);
            releases.push(release);
        }
        for (const [i, index] of indexes.entries()) {
            enqueue(
                index.runNextCompaction(signal).then((result) => {
                    const receipt = ok(result);
                    assert.ok(receipt);
                    finish("b" + i, receipt.id);
                }),
            );
        }
        await waitForJobs(8);
        const atBarrier = await withFetchTransport(
            async (url, options) => {
                assert.equal(String(url), endpoint);
                const id = new Headers(options.headers).get("x-fixture")!;
                assert.match(id, /^p[0-3]$/);
                await service(id);
                return new Response(
                    JSON.stringify({ choices: [{ message: { content: "summary " + id }, finish_reason: "stop" }] }),
                );
            },
            async () => {
                for (let i = 0; i < 4; i++) {
                    const id = "p" + i;
                    const target = createSummaryHttpCandidate(
                        {
                            protocol: "openai",
                            model: "fixture",
                            url: endpoint,
                            outputTokens: 512,
                            headers: { "x-fixture": id },
                            sessionId: id,
                        },
                        4096,
                    );
                    enqueue(
                        app.run(() =>
                            underPreflightBudget(async () => {
                                const text = await target.summarize(
                                    { instructions: "synthetic", content: "fixture " + id },
                                    signal,
                                );
                                assert.equal(text, "summary " + id);
                                finish(id, hash(text));
                            }),
                        ),
                    );
                }
                await waitForJobs(12);
                const n = app.summaryStats.jobs;
                assert.equal(started.size, 0);
                start = performance.now();
                for (const release of releases) release();
                await Promise.all(pending);
                return n;
            },
        );
        const totalUs = now();
        assert.equal(active, 0);
        for (const [i, index] of indexes.entries()) {
            const id = finished.find((x) => x.id === "b" + i)!.digest;
            const view = ok(await index.loadSummary({ id }));
            for (const [j, mark] of view.coverage.entries()) {
                const page = ok(await index.loadBookmark({ ref: mark.ref, revision: 2 }));
                assert.deepEqual(Buffer.from(page.bytes), texts[j]);
                verified++;
            }
            assert.equal(ok(await index.runNextCompaction()), null);
        }
        assert.equal(app.preflightQueueStats?.started, priority ? 4 : undefined);
        return {
            peak,
            atBarrier,
            verified,
            totalUs,
            advanced: app.preflightQueueStats?.advanced ?? 0,
            residual: app.summaryStats,
            finished: finished.sort((a, b) => a.startUs - b.startUs),
        };
    } finally {
        ctrl.abort();
        for (const release of releases) release();
        await Promise.allSettled(pending);
        for (const index of indexes) index.close();
        for (const dir of dirs) {
            assert.equal(realpathSync(dir), dir);
            assert.ok(dirname(dir) === root && basename(dir).startsWith("bc2-priority-"));
            rmSync(dir, { recursive: true, maxRetries: 3 });
        }
    }
}
const pairs = [];
for (let i = 0; i < 12; i++) {
    const first = i % 2 ? "priority" : "fifo";
    const a = await trial(first === "priority"),
        b = await trial(first === "fifo");
    pairs.push({ first, fifo: first === "fifo" ? a : b, priority: first === "priority" ? a : b });
}
const source = hash(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n"));
writeFileSync(
    "audit/preflight-priority.json",
    JSON.stringify({ node: process.version, cpu: cpus()[0]?.model, source, serviceMs, pairs }, null, 2) + "\n",
);
