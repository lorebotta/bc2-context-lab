import { strict as assert } from "node:assert";
import test from "node:test";
import { CompactionQueue, summaryPool } from "../src/bc2/compression/async-compaction.js";
import { recover } from "../src/bc2/compression/emergency-recovery.js";
import { acquireSummary, underPreflightBudget, withWireBudget } from "../src/bc2/wire-budget.js";
import { createContextOrchestrator } from "../src/index.js";
import { withFetchTransport } from "../src/fetch-transport.js";
import { fetchWithTimeout } from "../src/fetch-util.js";

const job = (id: string, session = "a", scope = "local") => ({ scope, session, id, tokens: 100, bytes: 1024 });
test("M10 bounded preflight priority protects the oldest ready lane and each session FIFO", () => {
    const q = new CompactionQueue();
    assert.equal(q.enqueue(job("older")), "queued");
    assert.equal(q.enqueue(job("same-session"), true), "queued");
    assert.equal(q.enqueue(job("normal", "b")), "queued");
    assert.equal(q.enqueue(job("normal", "b"), true), "duplicate");
    assert.equal(q.enqueue(job("gone", "c"), true), "queued");
    assert.equal(q.withdraw(job("gone", "c")), true);
    for (let i = 0; i < 10; i++) assert.equal(q.enqueue(job("u" + i, "urgent" + i), true), "queued");
    const order: string[] = [];
    while (q.stats.jobs) {
        const lease = q.take()!;
        order.push(lease.id);
        assert.ok(q.settle(lease));
    }
    assert.deepEqual(order, [
        "u0",
        "u1",
        "older",
        "u2",
        "u3",
        "normal",
        "u4",
        "u5",
        "u6",
        "u7",
        "u8",
        "u9",
        "same-session",
    ]);
});

test("M10 only trusted opt-in preflight work can overtake background sessions in the shared pool", async () => {
    const endpoint = "http://127.0.0.1:9/v1/responses";
    for (const enabled of [false, true]) {
        const app = createContextOrchestrator(
            [
                {
                    endpoint,
                    model: "m",
                    wire: "responses",
                    revision: "r",
                    window: 4096,
                    maxInput: 4000,
                    maxOutput: 512,
                    margin: 10,
                    count: () => ({ upper: 100 }),
                },
            ],
            enabled ? { prioritizePreflight: true } : {},
        );
        const signal = new AbortController().signal;
        const a = await summaryPool.acquire(job("hold"), signal);
        const b = await summaryPool.acquire(job("hold", "b"), signal);
        assert.ok(a && b);
        const order: string[] = [];
        const run = async (label: string, result: Promise<(() => void) | null>) => {
            const release = await result;
            assert.ok(release);
            order.push(label);
            release();
        };
        const pending = [run("background", summaryPool.acquire(job("normal", "bg"), signal))];
        const body = JSON.stringify({ model: "m", input: "x", max_output_tokens: 20 });
        for (const session of ["u1", "u2", "u3"]) {
            pending.push(
                run(
                    session,
                    app.run(() => underPreflightBudget(() => acquireSummary(session, endpoint, body, signal))),
                ),
            );
        }
        assert.equal(summaryPool.stats.running, 2);
        a();
        try {
            await Promise.all(pending);
        } finally {
            b();
        }
        assert.equal(summaryPool.stats.jobs, 0);
        assert.deepEqual(order, enabled ? ["u1", "u2", "background", "u3"] : ["background", "u1", "u2", "u3"]);
        assert.deepEqual(app.preflightQueueStats, enabled ? { started: 3, advanced: 2 } : undefined);
        if (enabled) assert.ok(Object.isFrozen(app.preflightQueueStats));
    }
});

test("M10 continuous arrivals cannot postpone a ready ordinary lane more than twice per grant", () => {
    const q = new CompactionQueue();
    const normal = (i: number) => job("fifo-" + i, "normal-" + i);
    for (let i = 0; i < 126; i++) assert.equal(q.enqueue(normal(i)), "queued");
    const urgent = (i: number) => job("pre-" + i, "urgent-" + i);
    for (let i = 0; i < 2; i++) assert.equal(q.enqueue(urgent(i), true), "queued");
    assert.equal(q.enqueue(urgent(2), true), "full");
    let urgentIndex = 0;
    for (let i = 0; i < 126; i++) {
        for (let j = 0; j < 2; j++) {
            const lease = q.take()!;
            assert.equal(lease.id, urgent(urgentIndex).id);
            assert.equal(lease.advanced, true);
            assert.ok(q.settle(lease));
            assert.equal(q.enqueue(urgent(urgentIndex + 2), true), "queued");
            urgentIndex++;
        }
        const lease = q.take()!;
        assert.equal(lease.id, normal(i).id);
        assert.equal(lease.advanced, undefined);
        assert.ok(q.settle(lease));
    }
    for (const i of [urgentIndex, urgentIndex + 1]) assert.equal(q.cancel("local", urgent(i).session), 1);
    assert.deepEqual(q.stats, { jobs: 0, tokens: 0, bytes: 0, running: 0 });
});

test("M10 priority cannot be forged via job fields or bypass cancellation, budget and per-host counters", async () => {
    const url = "http://127.0.0.1:9/v1/responses";
    const profile = {
        endpoint: url,
        model: "m",
        wire: "responses" as const,
        revision: "r",
        window: 4096,
        maxInput: 4000,
        maxOutput: 512,
        margin: 10,
        count: (wire: string) => ({ upper: wire.includes("over-limit") ? 5000 : 100 }),
    };
    assert.throws(
        () => createContextOrchestrator([profile], JSON.parse('{"prioritizePreflight":"yes"}')),
        /BUDGET_EXCEEDED/,
    );
    const first = createContextOrchestrator([profile], { prioritizePreflight: true });
    const second = createContextOrchestrator([profile], { prioritizePreflight: true });
    const signal = new AbortController().signal;
    const prepare = (host: typeof first, id: string, lifetime = signal) =>
        host.run(() =>
            underPreflightBudget(() =>
                acquireSummary(id, url, JSON.stringify({ model: "m", input: id, max_output_tokens: 20 }), lifetime),
            ),
        );
    const a = await summaryPool.acquire(job("hold"), signal);
    const b = await summaryPool.acquire(job("hold", "b"), signal);
    assert.ok(a && b);
    const order: string[] = [];
    const mark = (label: string) => (release: (() => void) | null) => {
        assert.ok(release);
        order.push(label);
        release();
    };
    try {
        const cancel = new AbortController();
        const waiting = prepare(first, "cancelled", cancel.signal);
        cancel.abort();
        assert.equal(await waiting, null);
        assert.equal(await prepare(first, "over-limit"), null);
        assert.deepEqual(first.preflightQueueStats, { started: 0, advanced: 0 });
        const spoof = { ...job("spoof", "s", "preflight"), urgent: true, prioritizePreflight: true };
        const pending = [
            summaryPool.acquire(job("regular", "r"), signal).then(mark("regular")),
            summaryPool.acquire(spoof, signal).then(mark("spoof")),
            prepare(first, "one").then(mark("one")),
            prepare(second, "two").then(mark("two")),
            prepare(second, "three").then(mark("three")),
        ];
        assert.equal(await prepare(first, "one"), null);
        assert.equal(summaryPool.stats.jobs, 7);
        a();
        await Promise.all(pending);
        assert.deepEqual(order, ["one", "two", "regular", "three", "spoof"]);
        assert.deepEqual(first.preflightQueueStats, { started: 1, advanced: 1 });
        assert.deepEqual(second.preflightQueueStats, { started: 2, advanced: 2 });
    } finally {
        a();
        b();
    }
    assert.equal(summaryPool.stats.jobs, 0);
});

test("round robin, active work charged until settlement, duplicate and foreign leases denied", () => {
    const q = new CompactionQueue();
    for (const j of [job("1"), job("2"), job("3", "b"), job("4", "c")]) assert.equal(q.enqueue(j), "queued");
    const a = q.take()!;
    const b = q.take()!;
    assert.equal(a.id, "1");
    assert.equal(b.id, "3");
    assert.equal(q.take(), undefined);
    assert.equal(q.enqueue(job("1")), "duplicate");
    assert.equal(q.settle({ ...a }), false);
    assert.equal(q.stats.tokens, 400);
    assert.equal(q.settle(a), true);
    assert.equal(q.settle(a), false);
    assert.equal(q.take()?.id, "4");
    assert.equal(q.settle(b), true);
    assert.equal(q.take()?.id, "2");
});
test("job, byte and token caps include running work and are isolated by scope", () => {
    const q = new CompactionQueue();
    for (let i = 0; i < 32; i++) assert.equal(q.enqueue(job(String(i))), "queued");
    const live = q.take()!;
    assert.equal(q.saturated("local", "a"), true);
    assert.equal(q.saturated("other", "a"), false);
    assert.equal(q.saturated("local", "b"), false);
    assert.equal(q.enqueue(job("32")), "full");
    assert.equal(q.enqueue(job("1", "a", "other")), "queued");
    assert.equal(q.cancel("local", "a"), 31);
    assert.equal(q.saturated("local", "a"), false);
    assert.equal(live.signal.aborted, true);
    assert.equal(q.stats.jobs, 2);
    assert.equal(q.settle(live), true);
    assert.equal(q.take()?.scope, "other");
    assert.equal(q.enqueue({ ...job("x"), bytes: 64 * 1024 ** 2 }), "full");
    for (const tokens of [-1, 0, Infinity, NaN, 1.25]) assert.equal(q.enqueue({ ...job("x"), tokens }), "invalid");
    assert.equal(q.enqueue({ ...job("large"), tokens: 50000 }), "queued");
    assert.equal(q.enqueue(job("next")), "full");
});
test("#8536: saturated queue cannot suppress emergency, transport never observes oversized request", async () => {
    const q = new CompactionQueue();
    let rejected = 0;
    for (let pending = 1035318; pending > 0; pending -= 50000) {
        const tokens = Math.min(pending, 50000);
        if (q.enqueue({ ...job(String(pending)), tokens }) === "full") rejected += tokens;
    }
    assert.equal(q.stats.tokens, 50000);
    assert.equal(rejected, 985318);
    const raw = JSON.stringify({ input: "中".repeat(362186), max_output_tokens: 1024 });
    const sealed = Buffer.from(raw);
    const small = JSON.stringify({ input: "m00001", max_output_tokens: 1024 });
    const limits = { window: 262144, output: 1024, margin: 0 };
    const count = (b: string) => (b === raw ? 362186 : b === small ? 128 : Infinity);
    const sent: string[] = [];
    await withFetchTransport(
        async (_, opts) => {
            const body = String(opts.body);
            sent.push(body);
            return new Response(null, { status: count(body) > limits.window ? 400 : 200 });
        },
        () =>
            withWireBudget(
                (_, b) => ({ input: count(b), limits }),
                async () => {
                    const send = (body: string) =>
                        fetchWithTimeout("http://127.0.0.1:9/responses", { method: "POST", body });
                    await assert.rejects(send(raw), { code: "BUDGET_EXCEEDED" });
                    const result = await recover({
                        body: raw,
                        limits,
                        count,
                        signal: new AbortController().signal,
                        stage: async (b) => ({ body: small, commit: async () => sealed.equals(Buffer.from(b)) }),
                    });
                    assert.ok(result.ok);
                    assert.equal(result.rounds, 1);
                    const response = await send(result.body);
                    response.clearTimer();
                    assert.equal(response.response.status, 200);
                },
            ),
    );
    assert.deepEqual(sent, [small]);
    assert.deepEqual(sealed, Buffer.from(raw));
});
test("summary slots serialize a session, remove cancelled waiters and keep capacity until release", async () => {
    const { SummaryPool } = await import("../src/bc2/compression/async-compaction.js");
    const pool = new SummaryPool();
    const ctrl = new AbortController();
    const a = await pool.acquire(job("a"), ctrl.signal);
    const b = await pool.acquire(job("b", "b"), ctrl.signal);
    assert.ok(a && b);
    const wait = new AbortController();
    const removed = pool.acquire(job("c", "c"), wait.signal);
    const same = pool.acquire(job("d"), ctrl.signal);
    const other = pool.acquire(job("e", "e"), ctrl.signal);
    assert.equal(pool.stats.jobs, 5);
    assert.equal(await pool.acquire(job("a"), ctrl.signal), null);
    wait.abort();
    assert.equal(await removed, null);
    assert.equal(pool.stats.jobs, 4);
    b();
    const e = await other;
    assert.ok(e);
    assert.equal(pool.stats.running, 2);
    a();
    const d = await same;
    assert.ok(d);
    a();
    assert.equal(pool.stats.running, 2);
    ctrl.abort();
    assert.equal(pool.stats.running, 2);
    e();
    d();
    assert.deepEqual(pool.stats, { jobs: 0, running: 0, tokens: 0, bytes: 0 });
    assert.equal(await pool.acquire(job("cancelled"), ctrl.signal), null);
});
test("external summary HTTP work shares the pool across requests until the last response chunk", async () => {
    const { createSummaryHttpCandidate } = await import("../src/external-summary-http.js");
    const url = "http://127.0.0.1:9/v1/chat/completions";
    let active = 0,
        peak = 0;
    const perSession = new Map<string, number>();
    const peaks: number[] = [];
    const send = (sessionId: string, content: string) =>
        withWireBudget(
            () => ({ input: 100, limits: { window: 4096, output: 512, margin: 10 } }),
            () =>
                underPreflightBudget(() => {
                    const candidate = createSummaryHttpCandidate(
                        { protocol: "openai", model: "m", headers: { "x-session": sessionId }, sessionId, url },
                        4096,
                    );
                    return candidate.summarize({ content, instructions: "summarize" }, new AbortController().signal);
                }),
        );
    await withFetchTransport(
        async (_, opts) => {
            const id = new Headers(opts.headers).get("x-session")!;
            perSession.set(id, (perSession.get(id) ?? 0) + 1);
            peaks.push(perSession.get(id)!);
            peak = Math.max(peak, ++active);
            return new Response(
                new ReadableStream({
                    start(c) {
                        setTimeout(() => {
                            active--;
                            perSession.set(id, perSession.get(id)! - 1);
                            c.enqueue(
                                Buffer.from(
                                    JSON.stringify({
                                        choices: [{ message: { content: "summary" }, finish_reason: "stop" }],
                                    }),
                                ),
                            );
                            c.close();
                        }, 10);
                    },
                }),
            );
        },
        async () => {
            const results = await Promise.all([send("a", "1"), send("a", "2"), send("b", "3"), send("c", "4")]);
            assert.deepEqual(results, Array(4).fill("summary"));
        },
    );
    assert.equal(peak, 2);
    assert.equal(Math.max(...peaks), 1);
    assert.equal(summaryPool.stats.jobs, 0);
});

test("capacity rejection is distinct from cancellation, invalid input and a duplicate", async () => {
    const { SummaryPool } = await import("../src/bc2/compression/async-compaction.js");
    const pool = new SummaryPool();
    const ctrl = new AbortController();
    let full = 0;
    const mark = () => {
        full++;
    };
    const first = { ...job("first"), tokens: 49999 };
    const hold = await pool.acquire(first, ctrl.signal, mark);
    assert.ok(hold);
    assert.equal(await pool.acquire(first, ctrl.signal, mark), null);
    assert.equal(await pool.acquire({ ...first, tokens: 50000 }, ctrl.signal, mark), null);
    assert.equal(await pool.acquire({ ...job("bad"), tokens: 0 }, ctrl.signal, mark), null);
    assert.equal(await pool.acquire(job("gone"), AbortSignal.abort(), mark), null);
    assert.equal(full, 0);
    assert.equal(await pool.acquire(job("second"), ctrl.signal, mark), null);
    assert.equal(full, 1);
    hold();
    const other = await pool.acquire(job("second"), ctrl.signal, mark);
    assert.ok(other);
    other();
    assert.equal(full, 1);
    assert.equal(pool.stats.jobs, 0);
});
