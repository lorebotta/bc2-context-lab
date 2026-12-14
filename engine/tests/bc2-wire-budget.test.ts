import { strict as assert } from "node:assert";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { fetchWithTimeout, _liveUpstreamTimersForTest } from "../src/fetch-util.js";
import { withFetchTransport } from "../src/fetch-transport.js";
import { underPreflightBudget, preflightBudget, withWireBudget, enforceWireBudget } from "../src/bc2/wire-budget.js";

test("final gate sees serialized bytes for direct and injected transports and keeps legacy requests isolated", async (t) => {
    const received: string[] = [];
    const provider = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        received.push(Buffer.concat(chunks).toString());
        res.end("ok");
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    t.after(() => {
        provider.close();
        provider.closeAllConnections();
    });
    const url = "http://127.0.0.1:" + (provider.address() as { port: number }).port;
    const send = async (body: string | Buffer, direct = false) => {
        const result = await fetchWithTimeout(url, { method: "POST", body }, 3000, undefined, direct);
        try {
            return await result.response.text();
        } finally {
            result.clearTimer();
        }
    };
    const accepted = JSON.stringify({ input: "é中" });
    const over = JSON.stringify({ input: "é中", tools: [{ name: "long" }] });
    const limits = { window: Buffer.byteLength(accepted) + 4, output: 3, margin: 1 };
    const guarded = () =>
        withWireBudget(
            (endpoint, body) => (endpoint === url ? { input: Buffer.byteLength(body), limits } : null),
            async () => {
                for (const direct of [true, false]) {
                    await assert.rejects(send(over, direct), { code: "BUDGET_EXCEEDED" });
                    assert.equal(await send(Buffer.from(accepted), direct), "ok");
                }
            },
        );
    const [legacy] = await Promise.all([send(over), guarded()]);
    assert.equal(legacy, "ok");
    assert.deepEqual(received.sort(), [over, accepted, accepted].sort());
    let calls = 0;
    await withFetchTransport(async () => {
        calls++;
        return new Response("ok");
    }, guarded);
    assert.equal(calls, 1);
    await withWireBudget(
        () => null,
        async () => {
            await assert.rejects(send(accepted), { code: "BUDGET_EXCEEDED" });
            await assert.rejects(send(Buffer.from([0xff])), { code: "BUDGET_EXCEEDED" });
        },
    );
    assert.equal(received.length, 4);
    assert.equal(_liveUpstreamTimersForTest(), 0);
});

test("context overflow never replays the same body, allows one smaller attempt and resets per request", async () => {
    const seen: string[] = [];
    const send = async (body: string) => {
        const result = await fetchWithTimeout("http://127.0.0.1:9/responses", { method: "POST", body });
        try {
            return await result.response.text();
        } finally {
            result.clearTimer();
        }
    };
    const limits = { window: 200, margin: 1, output: 10 };
    const error = '{"error":{"message":"maximum context length exceeded"}}';
    await withFetchTransport(
        async (_, opts) => {
            seen.push(String(opts.body));
            return new Response(error, { status: 400 });
        },
        async () => {
            const meter = (_: string, b: string) => ({ input: b.length, limits });
            await withWireBudget(meter, async () => {
                assert.equal(await send("abcdef"), error);
                await assert.rejects(send("abcdef"), { code: "PROVIDER_LIMIT" });
                await assert.rejects(send("zyxwvu"), { code: "PROVIDER_LIMIT" });
                assert.equal(await send("abc"), error);
                await assert.rejects(send("ab"), { code: "PROVIDER_LIMIT" });
            });
            await withWireBudget(meter, () => send("abcdef"));
        },
    );
    assert.deepEqual(seen, ["abcdef", "abc", "abcdef"]);
});

test("ordinary 400 is preserved and does not arm context recovery", async () => {
    const error = '{"error":{"message":"invalid tools"}}';
    await withFetchTransport(
        async () => new Response(error, { status: 400 }),
        () =>
            withWireBudget(
                () => ({ input: 10, limits: { window: 200, margin: 1, output: 10 } }),
                async () => {
                    for (let i = 0; i < 2; i++) {
                        const r = await fetchWithTimeout("http://127.0.0.1:9/responses", {
                            method: "POST",
                            body: "{}",
                        });
                        try {
                            assert.equal(await r.response.text(), error);
                        } finally {
                            r.clearTimer();
                        }
                    }
                },
            ),
    );
});

test("oversized error and HTTP 413 close replay without leaking errors or changing bytes", async () => {
    for (const [status, text] of [
        [400, "x".repeat(20000)],
        [503, "x".repeat(16384) + "maximum context length exceeded"],
        [413, "opaque"],
    ] as const) {
        const meter = () => ({ input: 10, limits: { window: 200, margin: 1, output: 10 } });
        let calls = 0;
        await withFetchTransport(
            async () => {
                calls++;
                return new Response(text, { status });
            },
            () =>
                withWireBudget(meter, async () => {
                    const send = () => fetchWithTimeout("http://127.0.0.1:9/responses", { method: "POST", body: "{}" });
                    const r = await send();
                    try {
                        await assert.rejects(send(), { code: "PROVIDER_LIMIT" });
                        assert.equal(await r.response.text(), text);
                        await assert.rejects(send(), { code: "PROVIDER_LIMIT" });
                    } finally {
                        r.clearTimer();
                    }
                }),
        );
        assert.equal(calls, 1);
    }
});

test("preflight and corrective work share a finite send budget and leave the main call independent", () => {
    const send = () => enforceWireBudget("https://test.invalid", { body: "{}", method: "POST" });
    withWireBudget(
        () => ({ input: 1, limits: { window: 8, output: 1, margin: 0 } }),
        () => {
            underPreflightBudget(() => {
                for (let n = 0; n < 3; n++) send();
            });
            assert.equal(preflightBudget(), undefined);
            underPreflightBudget(() => {
                assert.equal(preflightBudget()?.calls, 3);
                send();
                assert.throws(send, { code: "BUDGET_EXCEEDED" });
            });
            assert.equal(typeof send(), "function");
        },
    );
    assert.equal(send(), undefined);
});
test("BC2 bounds transient retries independent of an elevated legacy retry knob", async (t) => {
    const { fetchWithRetry } = await import("../src/fetch-util.js");
    for (const [key, value] of [
        ["BILI_REPLAY_RETRY_MAX", "6"],
        ["BILI_REPLAY_RETRY_BASE_MS", "0"],
    ]) {
        const before = process.env[key];
        process.env[key] = value;
        t.after(() => {
            if (before === undefined) delete process.env[key];
            else process.env[key] = before;
        });
    }
    for (const status of [429, 503]) {
        let sends = 0;
        const request = () =>
            fetchWithRetry("http://127.0.0.1:9/v1/chat/completions", { body: "{}", method: "POST" }, 1000, undefined);
        await withFetchTransport(
            async () => {
                sends++;
                return new Response('{"error":{"message":"temporary overload"}}', { status });
            },
            async () => {
                await assert.rejects(request());
                assert.equal(sends, 6);
                sends = 0;
                await withWireBudget(
                    () => ({ input: 10, limits: { window: 200, output: 10, margin: 1 } }),
                    () => assert.rejects(request()),
                );
                assert.equal(sends, 3);
            },
        );
    }
});

test("context recovery cannot resend even smaller bytes after downstream output", async () => {
    let started = false,
        sends = 0;
    await withFetchTransport(
        async () => {
            sends++;
            return new Response("context", { status: 413 });
        },
        () =>
            withWireBudget(
                (_, body) => ({ input: body.length, limits: { window: 200, output: 10, margin: 1 } }),
                async () => {
                    const send = async (body: string) => {
                        const r = await fetchWithTimeout("http://127.0.0.1:9/v1/responses", { method: "POST", body });
                        try {
                            return await r.response.text();
                        } finally {
                            r.clearTimer();
                        }
                    };
                    await send("abcdef");
                    started = true;
                    await assert.rejects(send("abc"), { code: "PROVIDER_LIMIT" });
                },
                () => started,
            ),
    );
    assert.equal(sends, 1);
});

test("a broken custom meter still fails closed with a typed error", () => {
    withWireBudget(
        () => JSON.parse('{"input":5,"limits":null}'),
        () => assert.throws(() => enforceWireBudget("https://test.invalid", { body: "{}" }), { code: "BUDGET_EXCEEDED" }),
    );
});
