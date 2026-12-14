import { bindUsageSession, deploymentCapacity, enforceWireBudget, underPreflightBudget } from "../src/bc2/wire-budget.js";
import { once } from "node:events";
import { createServer } from "node:http";
import { strict as assert } from "node:assert";
import test from "node:test";
import { createContextOrchestrator } from "../src/index.js";
import { fetchWithRetry, fetchWithTimeout } from "../src/fetch-util.js";
import { withFetchTransport } from "../src/fetch-transport.js";

const endpoint = "http://127.0.0.1:9/v1/responses";
const serialize = (input: string, model = "example", output = 20) =>
    JSON.stringify({ input, model, max_output_tokens: output });
const body = serialize("x".repeat(300));
const small = serialize("m00001");
const controller = new AbortController();
const options = { endpoint, body, signal: controller.signal };
function engine() {
    return createContextOrchestrator([
        {
            endpoint,
            model: "example",
            revision: "1",
            wire: "responses",
            window: 200,
            maxInput: 180,
            maxOutput: 40,
            margin: 10,
            count: (wire) => ({ upper: Buffer.byteLength(wire) }),
        },
    ]);
}

for (const mode of ["upper", "revision", "window"] as const) {
    test(`M01 preserves the initial deployment and counter values during dispatch: ${mode}`, async () => {
        let sends = 0;
        let reads = 0;
        const app = createContextOrchestrator([{
            endpoint,
            wire: "responses",
            model: "example",
            revision: "r1",
            window: 200,
            maxInput: 200,
            maxOutput: 40,
            margin: 10,
            count() {
                if (mode === "window") Reflect.set(this, "window", 500);
                return {
                    get upper() {
                        if (mode === "upper") return ++reads === 1 ? 171 : 1;
                        return mode === "window" ? 171 : 1;
                    },
                    get revision() {
                        return mode === "revision" && ++reads === 1 ? "other" : "r1";
                    },
                };
            },
        }]);
        await withFetchTransport(
            async () => {
                sends++;
                return new Response(null);
            },
            () => app.run(async () => {
                await assert.rejects(async () => {
                    const response = await fetchWithTimeout(endpoint, { method: "POST", body });
                    response.clearTimer();
                }, { code: "BUDGET_EXCEEDED" });
            }),
        );
        assert.equal(sends, 0);
        assert.equal(reads, mode === "window" ? 0 : 1);
    });
}

test("orchestrator rejects changed reservation or model before commit and checks rendered bytes again", async () => {
    const app = engine();
    let commits = 0;
    for (const candidate of [serialize("m00001", "example", 1), serialize("m00001", "other"), "{}"]) {
        const result = await app.prepare({
            ...options,
            stage: async () => ({ body: candidate, commit: async () => !!++commits }),
        });
        assert.equal(result.ok, false);
    }
    assert.equal(commits, 0);
    const ok = await app.prepare({ ...options, stage: async () => ({ body: small, commit: async () => !!++commits }) });
    assert.ok(ok.ok);
    assert.equal(commits, 1);
    let sends = 0;
    await withFetchTransport(
        async () => {
            sends++;
            return new Response(null);
        },
        () =>
            app.run(async () => {
                const send = (b: string) => fetchWithTimeout(endpoint, { method: "POST", body: b });
                await assert.rejects(send(body), { code: "BUDGET_EXCEEDED" });
                (await send(ok.body)).clearTimer();
            }),
    );
    assert.equal(sends, 1);
    assert.equal(app.queue.stats.jobs, 0);
});

test("real HTTP loopback preserves four wire payloads, including signed blocks, tool JSON and media", async (t) => {
    const observed: Buffer[] = [];
    const provider = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const part of req) chunks.push(part);
        observed.push(Buffer.concat(chunks));
        res.end("ok");
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    t.after(() => {
        provider.close();
        provider.closeAllConnections();
    });
    const origin = "http://127.0.0.1:" + (provider.address() as { port: number }).port;
    const args = '{ "text": "中", "value": 1.00 }';
    const cases = [
        [
            "anthropic",
            {
                max_tokens: 64,
                messages: [
                    { role: "assistant", content: [{ type: "thinking", thinking: "reason", signature: "fixture==" }] },
                ],
            },
        ],
        [
            "openai",
            {
                max_completion_tokens: 64,
                messages: [
                    {
                        role: "assistant",
                        tool_calls: [{ type: "function", id: "c", function: { name: "read", arguments: args } }],
                    },
                    { role: "tool", tool_call_id: "c", content: "done" },
                ],
            },
        ],
        [
            "responses",
            {
                max_output_tokens: 64,
                input: [
                    { type: "function_call", call_id: "c", name: "read", arguments: args },
                    { type: "function_call_output", call_id: "c", output: "done" },
                ],
            },
        ],
        [
            "google",
            {
                generationConfig: { maxOutputTokens: 64 },
                contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "AQID" } }] }],
            },
        ],
    ] as const;
    for (const [wire, payload] of cases) {
        const url = origin + "/" + wire;
        const expected = JSON.stringify({ model: "fixture", ...payload });
        const app = createContextOrchestrator([
            {
                endpoint: url,
                wire,
                model: "fixture",
                revision: "local-v1",
                window: 1024,
                maxInput: 944,
                maxOutput: 64,
                margin: 16,
                count: (serialized) => ({ upper: Buffer.byteLength(serialized) + 100 }),
            },
        ], { budgetMetrics: true });
        await app.run(async () => {
            const post = (body: string) => fetchWithTimeout(url, { method: "POST", body });
            const res = await post(expected);
            try {
                assert.equal(await res.response.text(), "ok");
            } finally {
                res.clearTimer();
            }
            await assert.rejects(post(JSON.stringify({ model: "fixture", ...payload, tools: ["x".repeat(900)] })), {
                code: "BUDGET_EXCEEDED",
            });
        });
        assert.deepEqual(observed.at(-1), Buffer.from(expected));
        assert.deepEqual(app.budgetStats, { NORMAL: 1, PREPARE: 0, COMPACT: 0, EMERGENCY: 1, exceeded: 1, unmeasured: 0 }, wire);
    }
    assert.equal(observed.length, 4);
});
test("staged recovery has a hard total of four subcalls and closes the scope at settlement", async () => {
    const app = engine();
    let sends = 0;
    let release!: () => void;
    const after = new Promise<void>((resolve) => {
        release = resolve;
    });
    let late!: Promise<void>;
    await withFetchTransport(
        async () => {
            sends++;
            return new Response(null);
        },
        async () => {
            const result = await app.prepare({
                ...options,
                stage: async () => {
                    const send = async () => {
                        (await fetchWithTimeout(endpoint, { method: "POST", body: small })).clearTimer();
                    };
                    late = after.then(() => assert.rejects(send(), { code: "BUDGET_EXCEEDED" }));
                    for (let i = 0; i < 4; i++) await send();
                    await assert.rejects(send(), { code: "BUDGET_EXCEEDED" });
                    return { body: small, commit: async () => true };
                },
            });
            release();
            await late;
            assert.ok(result.ok);
            assert.equal(sends, 4);
        },
    );
});
test("a detached stage cannot send after a successful recovery even with unused calls", async () => {
    let release!: () => void;
    const after = new Promise<void>((resolve) => {
        release = resolve;
    });
    let late!: Promise<void>;
    let sends = 0;
    await withFetchTransport(
        async () => {
            sends++;
            return new Response(null);
        },
        async () => {
            const result = await engine().prepare({
                ...options,
                stage: async () => {
                    late = after.then(() =>
                        assert.rejects(
                            fetchWithTimeout(endpoint, { method: "POST", body: small }).then((result) =>
                                result.clearTimer(),
                            ),
                            { code: "BUDGET_EXCEEDED" },
                        ),
                    );
                    return { body: small, commit: async () => true };
                },
            });
            release();
            await late;
            assert.ok(result.ok);
            assert.equal(sends, 0);
        },
    );
});
test("an overflow retry is bound to the rejected deployment and original reservation", async () => {
    const route = {
        endpoint,
        model: "example",
        revision: "r1",
        wire: "responses" as const,
        window: 500,
        maxInput: 400,
        maxOutput: 40,
        margin: 10,
        count: (wire: string) => ({ upper: Buffer.byteLength(wire) }),
    };
    const alt = endpoint + "/alternate";
    const app = createContextOrchestrator([route, { ...route, model: "other" }, { ...route, endpoint: alt }]);
    for (const [url, candidate] of [
        [alt, small],
        [endpoint, serialize("x", "other")],
        [endpoint, serialize("x", "example", 40)],
        [endpoint, serialize("x", "example", 10)],
    ]) {
        const sent: string[] = [];
        await withFetchTransport(
            async (_, opts) => {
                sent.push(String(opts.body));
                return new Response('{"error":{"message":"maximum context length exceeded"}}', { status: 400 });
            },
            () =>
                app.run(async () => {
                    const send = async (url: string, body: string) => {
                        const r = await fetchWithTimeout(url, { method: "POST", body });
                        try {
                            await r.response.text();
                        } finally {
                            r.clearTimer();
                        }
                    };
                    await send(endpoint, body);
                    await assert.rejects(send(url, candidate), { code: "PROVIDER_LIMIT" });
                    await send(endpoint, small);
                    assert.deepEqual(sent, [body, small]);
                }),
        );
    }
});

for (const boundary of ["request", "candidate", "commit", "slow commit"] as const) {
    test(`prepare checks cancellation and elapsed time before invoking callbacks at ${boundary}`, async () => {
        const cancel = new AbortController();
        let measurements = 0;
        let writes = 0;
        const stall = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        const app = createContextOrchestrator([{
            endpoint, model: "example", revision: "1", wire: "responses",
            window: 200, maxInput: 180, maxOutput: 40, margin: 10,
            count(wire) {
                measurements++;
                return { upper: Buffer.byteLength(wire) };
            },
        }]);
        const result = await app.prepare({
            endpoint,
            signal: cancel.signal,
            timeoutMs: boundary === "request" || boundary === "slow commit" ? 30 : 30000,
            get body() {
                if (boundary === "request") stall();
                return body;
            },
            stage: async () => ({
                get body() {
                    if (boundary === "candidate") cancel.abort();
                    return small;
                },
                get commit() {
                    if (boundary === "commit") cancel.abort();
                    if (boundary === "slow commit") stall();
                    return async () => !!++writes;
                },
            }),
        });
        assert.equal(writes, 0);
        assert.equal(measurements, boundary === "request" ? 0 : boundary === "candidate" ? 1 : 2);
        assert.deepEqual(result, { ok: false, code: "CANCELLED", rounds: 0 });
    });
}

test("the first synchronous measurement consumes the prepare deadline", async () => {
    let stages = 0;
    const app = createContextOrchestrator([
        {
            endpoint,
            model: "example",
            revision: "1",
            wire: "responses",
            window: 200,
            maxInput: 180,
            maxOutput: 40,
            margin: 10,
            count: (wire) => {
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
                return { upper: Buffer.byteLength(wire) };
            },
        },
    ]);
    for (const wire of [body, small]) {
        const result = await app.prepare({
            ...options,
            body: wire,
            timeoutMs: 5,
            stage: async () => {
                stages++;
                return null;
            },
        });
        assert.deepEqual(result, { ok: false, code: "CANCELLED", rounds: 0 });
    }
    assert.equal(stages, 0);
});
test("a synchronous stall in staging cannot send a late summary even before the abort timer runs", async () => {
    let sends = 0;
    await withFetchTransport(
        async () => {
            sends++;
            return new Response("ok");
        },
        async () => {
            const result = await engine().prepare({
                ...options,
                timeoutMs: 30,
                stage: async () => {
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
                    const late = await fetchWithTimeout(endpoint, { method: "POST", body: small });
                    late.clearTimer();
                    return null;
                },
            });
            assert.equal(sends, 0);
            assert.deepEqual(result, { ok: false, code: "CANCELLED", rounds: 0 });
        },
    );
});

test("trusted deadline bounds cannot be raised by an individual request", async () => {
    for (const preflightTimeoutMs of [0, -1, 1.1, 30001, NaN, Infinity])
        assert.throws(() => createContextOrchestrator([], { preflightTimeoutMs }), /BUDGET_EXCEEDED/);
    const app = createContextOrchestrator(
        [
            {
                endpoint,
                model: "example",
                revision: "1",
                wire: "responses",
                window: 200,
                maxInput: 180,
                maxOutput: 40,
                margin: 10,
                count: () => {
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
                    return { upper: 1 };
                },
            },
        ],
        { preflightTimeoutMs: 5 },
    );
    const result = await app.prepare({ ...options, timeoutMs: 30000, stage: async () => null });
    assert.deepEqual(result, { ok: false, code: "CANCELLED", rounds: 0 });
});

test("optional wire budget counters isolate hysteresis by bound session and deployment", () => {
    const profiles = ["example", "other"].map((model) => ({
        endpoint,
        model,
        revision: "v1",
        wire: "responses" as const,
        window: 140,
        margin: 20,
        maxInput: 110,
        maxOutput: 40,
        count: (raw: string) => ({ upper: Number(JSON.parse(raw).input) }),
    }));
    assert.throws(() => createContextOrchestrator(profiles, JSON.parse('{"budgetMetrics":"false"}')), /BUDGET_EXCEEDED/);
    const app = createContextOrchestrator(profiles, { budgetMetrics: true });
    assert.equal(createContextOrchestrator(profiles).budgetStats, undefined);
    const a = { id: "PRIVATE_SESSION" };
    const b = { id: "PRIVATE_SESSION" };
    function attempt(session: object, input: number, model = "example", output = 20) {
        return app.run(() => {
            bindUsageSession(session);
            return enforceWireBudget(endpoint, { body: serialize(String(input), model, output), method: "POST" });
        });
    }
    const empty = { NORMAL: 0, PREPARE: 0, COMPACT: 0, EMERGENCY: 0, exceeded: 0, unmeasured: 0 };
    assert.deepEqual(app.budgetStats, empty);
    app.run(() => {
        bindUsageSession(a);
        // Neither projected views nor summary subcalls represent a user send.
        assert.ok(deploymentCapacity(() => endpoint, serialize("99")));
        underPreflightBudget(() => enforceWireBudget(endpoint, { body: serialize("90"), method: "POST" }));
    });
    assert.deepEqual(app.budgetStats, empty);
    for (const n of [59, 60, 55, 80, 75, 90, 85]) assert.ok(attempt(a, n));
    const prior = app.budgetStats;
    assert.deepEqual(prior, { NORMAL: 1, PREPARE: 2, COMPACT: 2, EMERGENCY: 2, exceeded: 0, unmeasured: 0 });
    assert.ok(Object.isFrozen(prior));
    assert.ok(attempt(a, 85, "other"));
    assert.ok(attempt(b, 85));
    assert.ok(attempt(a, 85));
    assert.ok(attempt(a, 54));
    assert.ok(attempt(a, 72, "example", 40)); // 72 / (140 - 20 - 40) = 90%
    assert.throws(() => attempt(a, 101), { code: "BUDGET_EXCEEDED" });
    assert.throws(() => attempt(a, 1, "PRIVATE_UNKNOWN"), { code: "BUDGET_EXCEEDED" });
    assert.equal(prior?.EMERGENCY, 2);
    assert.deepEqual(app.budgetStats, { NORMAL: 2, PREPARE: 2, COMPACT: 4, EMERGENCY: 5, exceeded: 1, unmeasured: 1 });
    assert.doesNotMatch(JSON.stringify(app.budgetStats), /PRIVATE|example|other|127[.]0/);
});

test("confirmed context rejection survives a new dispatch for the same live session and exact wire only", async () => {
    const route = {
        endpoint,
        wire: "responses" as const,
        model: "example",
        revision: "pinned",
        window: 500,
        maxInput: 400,
        maxOutput: 40,
        margin: 10,
        count: (wire: string) => ({ upper: Buffer.byteLength(wire) }),
    };
    const alt = endpoint + "/other";
    const app = createContextOrchestrator([route, { ...route, endpoint: alt }]);
    const a = {};
    const b = {};
    const send = (session: object, wire = body, url = endpoint) =>
        app.run(async () => {
            bindUsageSession(session);
            const r = await fetchWithTimeout(url, { method: "POST", body: wire });
            try {
                await r.response.text();
                return r.response.status;
            } finally {
                r.clearTimer();
            }
        });
    let calls = 0;
    await withFetchTransport(
        async () => {
            calls++;
            return calls === 1
                ? new Response('{"error":{"message":"maximum context length exceeded"}}', { status: 400 })
                : new Response("ok");
        },
        async () => {
            assert.equal(await send(a), 400);
            await assert.rejects(send(a), { code: "PROVIDER_LIMIT" });
            assert.equal(calls, 1);
            assert.equal(await send(b), 200);
            assert.equal(await send(a, small), 200);
            assert.equal(await send(a, body, alt), 200);
            assert.equal(await send(a, serialize("y".repeat(300))), 200);
            await assert.rejects(send(a), { code: "PROVIDER_LIMIT" });
            assert.equal(calls, 5);
        },
    );
});

for (const status of [400, 413, 500, 502, 503, 504]) {
    test(`M01: a context marker on HTTP ${status} stops transient retries and preserves the original verdict`, async t => {
        const app = engine();
        const session = {};
        const error = JSON.stringify({ error: { message: "maximum context length exceeded", retryable: true } });
        const wire = serialize("a sufficiently long request");
        const seen: string[] = [];
        const retries: number[] = [];
        const prior = process.env.BILI_REPLAY_RETRY_BASE_MS;
        process.env.BILI_REPLAY_RETRY_BASE_MS = "0";
        t.after(() => {
            if (prior === undefined) delete process.env.BILI_REPLAY_RETRY_BASE_MS;
            else process.env.BILI_REPLAY_RETRY_BASE_MS = prior;
        });
        await withFetchTransport(async (_, opts) => {
            seen.push(String(opts.body));
            if (opts.body !== wire) return new Response("shortened");
            const bytes = Buffer.from(error);
            return new Response(new ReadableStream({
                start(controller) {
                    controller.enqueue(bytes.subarray(0, 29));
                    controller.enqueue(bytes.subarray(29));
                    controller.close();
                },
            }), { status });
        }, async () => {
            const send = async (value: string) => {
                const r = await fetchWithRetry(endpoint, { method: "POST", body: value }, 1000, undefined,
                    e => retries.push(e.status));
                try { return await r.response.text(); } finally { r.clearTimer(); }
            };
            await app.run(async () => {
                bindUsageSession(session);
                await assert.rejects(send(wire), { status, body: error, attempts: 1 });
                assert.deepEqual(retries, []);
                assert.equal(await send(small), "shortened");
                await assert.rejects(send(serialize("x")), { code: "PROVIDER_LIMIT" });
            });
            await app.run(async () => {
                bindUsageSession(session);
                await assert.rejects(send(wire), { code: "PROVIDER_LIMIT" });
            });
            assert.deepEqual(seen, [wire, small]);
        });
    });
}

test("rejection memory does not cross unbound requests, profiles, or unconfirmed error responses", async () => {
    const session = {};
    const app = engine();
    const wire = serialize("ordinary");
    const ack = async (target: ReturnType<typeof engine>, status: number, content: string, bind = true) => {
        await target.run(async () => {
            if (bind) bindUsageSession(session);
            const observe = enforceWireBudget(endpoint, { method: "POST", body: wire });
            assert.ok(observe);
            const outgoing = observe(new Response(content, { status }));
            assert.equal(await new Response(outgoing).text(), content);
        });
    };
    for (const [status, message] of [
        [400, "unknown field"],
        [400, "x".repeat(17000)],
        [413, "gateway limit"],
        [502, "temporary backend failure"],
        [503, "x".repeat(17000)],
        [200, "maximum context length exceeded"],
    ] as const) {
        await ack(app, status, message);
        await ack(app, 200, "ok");
    }
    await ack(app, 400, "maximum context length exceeded", false);
    await ack(app, 200, "ok");
    await ack(engine(), 400, "maximum context length exceeded");
    await ack(app, 200, "ok");
});

test("confirmed context rejection history retains at most eight unique wire digests", async () => {
    const app = engine();
    const session = {};
    const attempt = (n: number) => app.run(() => {
        bindUsageSession(session);
        return enforceWireBudget(endpoint, { method: "POST", body: serialize(String(n)) });
    });
    const error = "maximum context length exceeded";
    for (let i = 0; i < 9; i++) {
        const observe = attempt(i);
        assert.ok(observe);
        assert.equal(await new Response(observe(new Response(error, { status: 400 }))).text(), error);
    }
    assert.ok(attempt(0));
    for (let i = 1; i < 9; i++) assert.throws(() => attempt(i), { code: "PROVIDER_LIMIT" });
});

test("confirmed context rejection belongs to the session at send even after a delayed rebind", async () => {
    const app = engine();
    const a = {};
    const b = {};
    const attempt = () => enforceWireBudget(endpoint, { method: "POST", body: small });
    const error = "maximum context length exceeded";
    const reply = (observe: ReturnType<typeof attempt>) => {
        assert.ok(observe);
        return new Response(observe(new Response(error, { status: 400 }))).text();
    };
    await app.run(async () => {
        bindUsageSession(a, { disabled: true });
        const observe = attempt();
        bindUsageSession(b);
        assert.equal(await reply(observe), error);
    });
    app.run(() => {
        bindUsageSession(a);
        assert.throws(attempt, { code: "PROVIDER_LIMIT" });
    });
    await app.run(async () => {
        bindUsageSession(b);
        await underPreflightBudget(async () => {
            assert.equal(await reply(attempt()), error);
        });
    });
    app.run(() => {
        bindUsageSession(b);
        assert.ok(attempt());
    });
});

test("confirmed summary rejection blocks only the identical summary on the next dispatch", async () => {
    const app = engine();
    const session = {};
    let sends = 0;
    async function send(target: object, wire: string, summary: boolean) {
        return app.run(async () => {
            bindUsageSession(target, { disabled: true });
            const dispatch = async () => {
                const r = await fetchWithTimeout(endpoint, { method: "POST", body: wire });
                try {
                    await r.response.text();
                    return r.response.status;
                } finally {
                    r.clearTimer();
                }
            };
            return summary ? underPreflightBudget(dispatch) : dispatch();
        });
    }
    await withFetchTransport(async () => {
        sends++;
        return sends === 1
            ? new Response('{"error":{"message":"maximum context length exceeded"}}', { status: 400 })
            : new Response("ok");
    }, async () => {
        assert.equal(await send(session, small, true), 400);
        await assert.rejects(send(session, small, true), {code: "PROVIDER_LIMIT"});
        assert.equal(sends, 1);
        assert.equal(await send({}, small, true), 200);
        assert.equal(await send(session, small, false), 200);
        assert.equal(await send(session, serialize("ok"), true), 200);
        assert.equal(sends, 4);
    });
});
