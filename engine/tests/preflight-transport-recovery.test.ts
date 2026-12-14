import { mkdtempSync, readdirSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { underPreflightBudget, withWireBudget } from "../src/bc2/wire-budget.js";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { afterEach, test } from "node:test";
import { createCore, defaultConfig, defaultPrompts, type CoreMessage } from "acp-kernel";
import { preflightCompress, type PreflightDeps } from "../src/preflight.ts";
import { _liveUpstreamTimersForTest, _resetFetchUtilForTest } from "../src/fetch-util.ts";
import { getSession } from "../src/session.ts";
import { getStore, SessionStore, _setStoreForTest } from "../src/persist.ts";

process.env.NODE_ENV = "test";
process.env.BILI_REPLAY_RETRY_MAX = "3";
process.env.BILI_REPLAY_RETRY_BASE_MS = "0";
_setStoreForTest(new SessionStore({ enabled: false }));

const SUMMARY = "SUMMARY: keep the task goal, exact acceptance criteria and next step; the repeated fixture output is disposable.";
const PARTIAL = "PARTIAL_SUMMARY_MUST_NOT_BE_APPLIED";

afterEach(() => {
    assert.equal(_liveUpstreamTimersForTest(), 0, "each attempt releases its upstream idle timer");
    _resetFetchUtilForTest();
    process.env.BILI_REPLAY_RETRY_BASE_MS = "0";
});

function fixture(url: string, signal?: AbortSignal) {
    const logs: string[] = [];
    const session = getSession(`transport-${randomUUID()}`);
    session.metadata.preflightStreamSummary = true;
    const messages: CoreMessage[] = [
        { id: "first", role: "user", contentType: "text", text: "Keep the task goal and acceptance criteria." },
        { id: "large", role: "assistant", contentType: "text", text: "FILLER_".repeat(4000) },
        { id: "last", role: "user", contentType: "text", text: "Continue the task." },
    ];
    const deps: PreflightDeps = {
        core: createCore(), session,
        config: defaultConfig(6000, { preserveRecentMessages: 0, preserveRecentTokens: 0 }),
        prompts: defaultPrompts, protocol: "responses", url,
        headers: {}, model: "test-model", signal,
        log: (_level, message) => { logs.push(message); },
    };
    return { deps, messages, logs, session };
}

function success(res: http.ServerResponse, summary = SUMMARY) {
    const event = { type: "response.completed", response: { status: "completed", output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: summary }] },
    ] } };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(event)}\n\n`);
}

function disconnectBody(res: http.ServerResponse) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: PARTIAL })}\n\n`);
    setTimeout(() => res.destroy(), 20);
}

async function withUpstream(handler: (res: http.ServerResponse, attempt: number) => void,
    run: (url: string, attempts: () => number) => Promise<void>) {
    let count = 0;
    const server = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => handler(res, ++count));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    try {
        await run(`http://127.0.0.1:${address.port}/responses`, () => count);
    } finally {
        const closed = once(server, "close");
        server.close();
        server.closeIdleConnections?.();
        server.closeAllConnections();
        await closed;
    }
}

test("preflight retries a 200 summary body socket reset, applying only the complete retry", async () => {
    await withUpstream((res, attempt) => attempt === 1 ? disconnectBody(res) : success(res), async (url, attempts) => {
        const f = fixture(url);
        const result = await preflightCompress(f.deps, f.messages);
        assert.equal(result.fitsWindow, true, result.failure?.detail);
        // 3, not 2: #668 bounds every summary input to the chunk budget, so the
        // over-budget fixture message splits into two chunks — one request per chunk.
        assert.equal(attempts(), 3);
        assert.equal(result.compressedRanges, 1);
        const blocks = JSON.stringify(f.session.state.blocks);
        assert.ok(blocks.includes(SUMMARY));
        assert.ok(!blocks.includes(PARTIAL));
        assert.match(f.logs.join("\n"), /body.*UND_ERR_SOCKET/);
    });
});

test("preflight retries a socket reset before summary headers", async () => {
    await withUpstream((res, attempt) => attempt === 1 ? res.destroy() : success(res), async (url, attempts) => {
        const f = fixture(url);
        const result = await preflightCompress(f.deps, f.messages);
        assert.equal(result.fitsWindow, true, result.failure?.detail);
        // 3, not 2: see the bounded-chunk note in the body-reset test above.
        assert.equal(attempts(), 3);
        assert.match(f.logs.join("\n"), /request.*UND_ERR_SOCKET/);
    });
});

test("preflight shares one attempt budget across HTTP 503 and body transport failures", async () => {
    await withUpstream((res, attempt) => {
        if (attempt === 1) res.writeHead(503).end("temporary unavailable");
        else disconnectBody(res);
    }, async (url, attempts) => {
        const f = fixture(url);
        const result = await preflightCompress(f.deps, f.messages);
        assert.equal(attempts(), 3);
        assert.equal(result.fitsWindow, false);
        assert.equal(result.failure?.kind, "upstream");
        assert.equal(result.failure?.retryable, true);
        assert.match(result.failure?.detail ?? "", /body.*UND_ERR_SOCKET/);
        assert.equal(f.session.state.blocks.length, 0);
    });
});

test("preflight reports gzip decoding failure with its cause, skips the in-loop retry, but keeps it client-retryable", async () => {
    await withUpstream(res => {
        res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
        res.end("not gzip");
    }, async (url, attempts) => {
        const f = fixture(url);
        const result = await preflightCompress(f.deps, f.messages);
        assert.equal(attempts(), 1);
        // #1987: the call did not complete — no upstream verdict on the content — so the
        // client may still retry the turn even though bili does not loop on it here.
        assert.equal(result.failure?.retryable, true);
        assert.match(result.failure?.detail ?? "", /body.*Z_DATA_ERROR/);
        assert.equal(f.session.state.blocks.length, 0);
    });
});

test("preflight respects client cancellation during summary body reading", async () => {
    const controller = new AbortController();
    await withUpstream(res => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: ");
        setTimeout(() => controller.abort(), 20);
    }, async (url, attempts) => {
        const f = fixture(url, controller.signal);
        const result = await preflightCompress(f.deps, f.messages);
        assert.equal(attempts(), 1);
        assert.equal(result.failure?.kind, "aborted");
        assert.equal(result.failure?.retryable, undefined);
        assert.equal(f.session.state.blocks.length, 0);
    });
});

test("preflight cancellation during HTTP backoff does not make another request", async () => {
    process.env.BILI_REPLAY_RETRY_BASE_MS = "1000";
    const controller = new AbortController();
    await withUpstream(res => {
        res.writeHead(503).end("temporary unavailable");
    }, async (url, attempts) => {
        const f = fixture(url, controller.signal);
        f.deps.log = (_level, message) => {
            f.logs.push(message);
            if (message.includes("retrying")) {
                assert.equal(_liveUpstreamTimersForTest(), 0, "timer is cleared before retry backoff");
                controller.abort();
            }
        };
        const result = await preflightCompress(f.deps, f.messages);
        assert.equal(attempts(), 1);
        assert.equal(result.failure?.kind, "aborted");
        assert.equal(f.session.state.blocks.length, 0);
    });
});

test("preflight never retries unknown or abort errors in-loop and does not echo sensitive exception text", async () => {
    const secret = "https://user:secret@example.invalid/?api_key=private-key";
    // #1987: an unknown transport death is still retryable FOR THE CLIENT (no upstream
    // verdict was rendered); an abort is not. In-loop, neither is retried.
    const cases: Array<[unknown, boolean | undefined]> = [
        [new TypeError(secret, { cause: new Error(secret) }), true],
        [Object.assign(new Error(secret, { cause: Object.assign(new Error(secret), { code: "ECONNRESET" }) }), { name: "AbortError" }), undefined],
    ];
    const originalFetch = globalThis.fetch;
    try {
        for (const [error, expectedRetryable] of cases) {
            let attempts = 0;
            globalThis.fetch = async () => { attempts++; throw error; };
            const f = fixture("http://127.0.0.1/unused");
            const result = await preflightCompress(f.deps, f.messages);
            assert.equal(attempts, 1);
            assert.equal(result.failure?.retryable, expectedRetryable);
            assert.match(result.failure?.detail ?? "", /summary request failed/);
            const visible = f.logs.join("\n") + result.failure?.detail;
            assert.doesNotMatch(visible, /secret|private-key|example\.invalid/);
            assert.equal(f.session.state.blocks.length, 0);
        }
    } finally {
        globalThis.fetch = originalFetch;
    }
});

function netFailure(code: string, message: string): Error {
    return new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });
}

test("preflight retries connect-timeout and DNS summary failures within the budget (#1987 main-path parity)", async () => {
    const originalFetch = globalThis.fetch;
    try {
        for (const [code, label] of [["UND_ERR_CONNECT_TIMEOUT", "connect timeout"], ["ENOTFOUND", "DNS failure"]] as const) {
            let attempts = 0;
            globalThis.fetch = async () => { attempts++; throw netFailure(code, label); };
            const f = fixture("http://127.0.0.1/unused");
            const result = await preflightCompress(f.deps, f.messages);
            // The main model-request path replays exactly these kinds (#1453); the
            // summary path used to die on attempt 1 for them.
            assert.equal(attempts, 3, `${code}: full replay budget consumed`);
            assert.equal(result.failure?.kind, "upstream");
            assert.equal(result.failure?.retryable, true);
            assert.match(result.failure?.detail ?? "", new RegExp(`code=${code}`));
            assert.equal(f.session.state.blocks.length, 0);
        }
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("preflight marks TLS trust failures client-retryable without in-loop retry and names the CA remedy (#1987)", async () => {
    const originalFetch = globalThis.fetch;
    try {
        for (const [code, withHint] of [
            ["DEPTH_ZERO_SELF_SIGNED_CERT", true],
            ["CERT_HAS_EXPIRED", true],
            ["EPROTO", false],
        ] as Array<[string, boolean]>) {
            let attempts = 0;
            globalThis.fetch = async () => { attempts++; throw netFailure(code, `tls ${code}`); };
            const f = fixture("http://127.0.0.1/unused");
            const result = await preflightCompress(f.deps, f.messages);
            // A bad CA does not self-heal in the backoff window — no in-loop retry
            // (the main path treats tls kinds the same way) — but the turn itself
            // stays retryable once the operator fixes the CA.
            assert.equal(attempts, 1, `${code}: no in-loop retry`);
            assert.equal(result.failure?.kind, "upstream");
            assert.equal(result.failure?.retryable, true, `${code}: client-retryable`);
            if (withHint) {
                assert.match(result.failure?.detail ?? "", /NODE_EXTRA_CA_CERTS/);
                assert.match(result.failure?.detail ?? "", /security software/);
            } else {
                assert.doesNotMatch(result.failure?.detail ?? "", /NODE_EXTRA_CA_CERTS/);
            }
            assert.equal(f.session.state.blocks.length, 0);
        }
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("preflight retries tightened first-byte timeouts (UPSTREAM_FIRST_BYTE_TIMEOUT) in-loop", async () => {
    const prevFirstByte = process.env.BILI_UPSTREAM_FIRST_BYTE_MS;
    const prevMax = process.env.BILI_REPLAY_RETRY_MAX;
    process.env.BILI_UPSTREAM_FIRST_BYTE_MS = "150";
    process.env.BILI_REPLAY_RETRY_MAX = "3";
    try {
        await withUpstream((res, attempt) => {
            if (attempt === 1) {
                res.socket?.pause();
                return;
            }
            success(res);
        }, async (url, attempts) => {
            const f = fixture(url);
            const result = await preflightCompress(f.deps, f.messages);
            assert.equal(result.fitsWindow, true, result.failure?.detail);
            assert.equal(attempts(), 3);
            assert.equal(result.compressedRanges, 1);
            assert.match(f.logs.join("\n"), /UPSTREAM_FIRST_BYTE_TIMEOUT/);
            assert.match(f.logs.join("\n"), /retrying/);
        });
    } finally {
        if (prevFirstByte === undefined) delete process.env.BILI_UPSTREAM_FIRST_BYTE_MS;
        else process.env.BILI_UPSTREAM_FIRST_BYTE_MS = prevFirstByte;
        if (prevMax === undefined) delete process.env.BILI_REPLAY_RETRY_MAX;
        else process.env.BILI_REPLAY_RETRY_MAX = prevMax;
    }
});

test("preflight non-streaming summary learns SSE on tightened first-byte timeout instead of burning retries", async () => {
    const prevFirstByte = process.env.BILI_UPSTREAM_FIRST_BYTE_MS;
    const prevMax = process.env.BILI_REPLAY_RETRY_MAX;
    process.env.BILI_UPSTREAM_FIRST_BYTE_MS = "150";
    process.env.BILI_REPLAY_RETRY_MAX = "3";
    let nonStreamHits = 0;
    let streamHits = 0;
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean };
            if (parsed.stream === true) {
                streamHits += 1;
                success(res);
                return;
            }
            nonStreamHits += 1;
            res.socket?.pause();
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    try {
        const f = fixture(`http://127.0.0.1:${address.port}/responses`);
        delete f.session.metadata.preflightStreamSummary;
        const result = await preflightCompress(f.deps, f.messages);
        assert.equal(result.fitsWindow, true, result.failure?.detail);
        assert.equal(nonStreamHits, 1, "surfaces immediately after 1 non-streaming first-byte timeout");
        assert.ok(streamHits >= 1, "falls back to SSE immediately");
        assert.equal(f.session.metadata.preflightStreamSummary, true, "learns SSE for the session");
    } finally {
        if (prevFirstByte === undefined) delete process.env.BILI_UPSTREAM_FIRST_BYTE_MS;
        else process.env.BILI_UPSTREAM_FIRST_BYTE_MS = prevFirstByte;
        if (prevMax === undefined) delete process.env.BILI_REPLAY_RETRY_MAX;
        else process.env.BILI_REPLAY_RETRY_MAX = prevMax;
        const closed = once(server, "close");
        server.close();
        server.closeIdleConnections?.();
        server.closeAllConnections();
        await closed;
    }
});

test("preflight exhausted first-byte timeouts remain client-retryable", async () => {
    const prevFirstByte = process.env.BILI_UPSTREAM_FIRST_BYTE_MS;
    const prevMax = process.env.BILI_REPLAY_RETRY_MAX;
    process.env.BILI_UPSTREAM_FIRST_BYTE_MS = "120";
    process.env.BILI_REPLAY_RETRY_MAX = "2";
    try {
        await withUpstream((res) => {
            res.socket?.pause();
        }, async (url, attempts) => {
            const f = fixture(url);
            const result = await preflightCompress(f.deps, f.messages);
            assert.equal(attempts(), 2);
            assert.equal(result.fitsWindow, false);
            assert.equal(result.failure?.kind, "upstream");
            assert.equal(result.failure?.retryable, true);
            assert.match(result.failure?.detail ?? "", /UPSTREAM_FIRST_BYTE_TIMEOUT/);
            assert.equal(f.session.state.blocks.length, 0);
        });
    } finally {
        if (prevFirstByte === undefined) delete process.env.BILI_UPSTREAM_FIRST_BYTE_MS;
        else process.env.BILI_UPSTREAM_FIRST_BYTE_MS = prevFirstByte;
        if (prevMax === undefined) delete process.env.BILI_REPLAY_RETRY_MAX;
        else process.env.BILI_REPLAY_RETRY_MAX = prevMax;
    }
});

test("BC2 revision checks reject invalid or lost ledger frontiers without changing legacy dispatch", async () => {
    const run = (f: ReturnType<typeof fixture>) => withWireBudget(
        () => ({ input: 100, limits: { window: 6000, output: 100, margin: 0 } }),
        () => underPreflightBudget(() => preflightCompress(f.deps, f.messages)),
    );
    let lose = false;
    await withUpstream((res) => { lose = true; success(res); }, async (url, attempts) => {
        for (const n of [NaN, -1, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
            const f = fixture(url);
            f.deps.readEgressSeq = () => n;
            await assert.rejects(run(f), { message: "STALE_REVISION" });
            assert.equal(f.session.state.blocks.length, 0);
        }
        assert.equal(attempts(), 0);
        const f = fixture(url);
        f.deps.readEgressSeq = () => {
            if (lose) throw new Error("private driver diagnostic");
            return 10;
        };
        await assert.rejects(run(f), { message: "STALE_REVISION" });
        assert.equal(f.session.state.blocks.length, 0);
        assert.equal(attempts(), 1);
        assert.doesNotMatch(f.logs.join("\n"), /private driver diagnostic/);
        lose = false;
        const split = fixture(url);
        split.deps.readEgressSeq = () => 10;
        split.deps.readBlockSeq = () => undefined;
        await assert.rejects(run(split), { message: "STALE_REVISION" });
        assert.equal(attempts(), 1);
        split.deps.readBlockSeq = () => lose ? 2 : 1;
        await assert.rejects(run(split), { message: "STALE_REVISION" });
        assert.equal(attempts(), 2);
        assert.equal(split.session.state.blocks.length, 0);
        const control = fixture(url);
        control.deps.readEgressSeq = () => { throw new Error("legacy must not inspect the BC2 revision"); };
        const legacy = await preflightCompress(control.deps, control.messages);
        assert.equal(legacy.compressedRanges, 1);
    });
});

test("BC2 retains provider failure evidence independently of rejected fold state", async (t) => {
    await withUpstream((res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
            choices: [{ message: { role: "assistant", content: "", reasoning_content: "internal" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 0 },
        }));
    }, async (url, attempts) => {
        const f = fixture(url);
        f.deps.protocol = "openai";
        f.deps.overflowInput = 8000;
        f.deps.priceCandidate = () => false;
        f.deps.streamSummaryOff = true;
        const run = () => withWireBudget(
            () => ({ input: 100, limits: { window: 6000, output: 100, margin: 0 } }),
            () => underPreflightBudget(() => preflightCompress(f.deps, f.messages)),
        );
        const probe = () => f.session.metadata.deterministicEmptyProbe as { strikes: number; dead: boolean } | undefined;
        for (let i = 0; i < 3 && !probe()?.dead; i++) {
            await run();
            assert.ok(probe()?.strikes, "a completed provider attempt must survive planning");
        }
        assert.equal(probe()?.dead, true);
        const before = attempts();
        await run();
        assert.equal(attempts(), before + 1);
        assert.equal(f.session.state.blocks.length, 0);
        assert.equal(f.session.stats.compressCreditTokens, 0);
        t.diagnostic(JSON.stringify({ armedAfter: before, next: attempts() - before }));
    });
});

test("BC2 structural skips never schedule a speculative session for persistence", async (t) => {
    const f = fixture("http://127.0.0.1:9/responses");
    const saves: unknown[] = [];
    t.mock.method(getStore(), "scheduleSave", (session: unknown) => saves.push(session));
    const apply = f.deps.core.applyCompression.bind(f.deps.core);
    f.deps.core = {
        ...f.deps.core,
        applyCompression(input) {
            const out = apply(input);
            return {
                ...out, state: input.state,
                result: { ...out.result, blocksCreated: 0, warnings: ["folded nothing — all of its content is protected or filtered"] },
            };
        },
    };
    f.deps.overflowInput = 8000;
    f.deps.priceCandidate = () => false;
    await withWireBudget(
        () => ({ input: 100, limits: { window: 6000, output: 100, margin: 0 } }),
        () => underPreflightBudget(() => preflightCompress(f.deps, f.messages)),
    );
    assert.ok(f.logs.some((msg) => msg.includes("folded nothing")));
    assert.equal(saves.filter((s) => s !== f.session).length, 0);
    assert.equal(f.session.state.blocks.length, 0);
});

test("BC2 rejects changed source bytes, ordering or refs even at an unchanged revision", async () => {
    let mutate: (() => void) | undefined;
    await withUpstream((res) => { mutate?.(); mutate = undefined; success(res); }, async (url, attempts) => {
        for (const mode of ["text", "order", "refs", "role", "during-price"]) {
            const f = fixture(url);
            const before = attempts();
            // The host prepares a real ref map before invoking preflight.
            f.session.state = f.deps.core.processTurn({
                messages: f.messages, state: f.session.state, config: f.deps.config,
                tokenCount: 8000, renderTags: "text-only",
            }).state;
            const epoch = f.session.revisionEpoch;
            f.deps.readEgressSeq = () => 42;
            f.deps.overflowInput = 8000;
            f.deps.priceCandidate = () => {
                if (mode === "during-price") f.messages[1].text = "PRIVATE_CHANGED_SOURCE";
                return true;
            };
            mutate = () => {
                if (mode === "text") f.messages[1].text = "PRIVATE_CHANGED_SOURCE";
                if (mode === "order") f.messages.reverse();
                if (mode === "role") f.messages[1].role = "system";
                if (mode === "refs") f.session.state.messageRefs.byRaw["large"] = "m42424";
            };
            const task = withWireBudget(
                () => ({ input: 100, limits: { window: 6000, output: 100, margin: 0 } }),
                () => underPreflightBudget(() => preflightCompress(f.deps, f.messages)),
            );
            await assert.rejects(task, { message: "STALE_REVISION" }, mode);
            assert.equal(attempts() - before, mode === "during-price" ? 2 : 1, mode);
            assert.equal(f.session.state.blocks.length, 0);
            assert.equal(f.session.revisionEpoch, epoch);
            assert.equal(f.session.stats.compressCreditTokens, 0);
            assert.doesNotMatch(f.logs.join("\n"), /PRIVATE_CHANGED_SOURCE/);
        }
    });
});

test("BC2 binds shorthand and padded summary citations to the selected source ids", async () => {
    let candidate = "";
    await withUpstream((res) => success(res, candidate), async (url) => {
        for (const mode of ["direct", "short", "unknown", "bad-block", "zero", "reserved"]) {
            const f = fixture(url);
            f.session.state = f.deps.core.processTurn({
                messages: f.messages, state: f.session.state, config: f.deps.config,
                tokenCount: 8000, renderTags: "text-only",
            }).state;
            const source = f.session.state.messageRefs.byRaw.large;
            const citation = mode === "direct" ? source
                : mode === "short" ? "M" + Number(source.slice(1))
                : mode === "unknown" ? "M9999999"
                : mode === "bad-block" ? "b123"
                : mode === "zero" ? "m00000"
                : "\nMEDIA REFS (verbatim re-access handles — preserve when distilling):\n- PRIVATE_HANDLE";
            candidate = SUMMARY + " " + citation;
            f.deps.overflowInput = 8000;
            f.deps.priceCandidate = () => true;
            const result = withWireBudget(
                () => ({ input: 100, limits: { window: 6000, output: 100, margin: 0 } }),
                () => underPreflightBudget(() => preflightCompress(f.deps, f.messages)),
            );
            if (mode === "direct" || mode === "short") {
                assert.equal((await result).compressedRanges, 1, mode);
                assert.ok(f.session.state.blocks[0].summary.includes(citation));
            } else {
                await assert.rejects(result, { message: "INTEGRITY_ERROR" }, mode);
                assert.equal(f.session.state.blocks.length, 0);
                assert.equal(f.session.stats.compressCreditTokens, 0);
                assert.doesNotMatch(f.logs.join("\n"), /PRIVATE_HANDLE|9999999/);
            }
        }
        candidate = SUMMARY + " legacy m9999999";
        const legacy = fixture(url);
        assert.equal((await preflightCompress(legacy.deps, legacy.messages)).compressedRanges, 1);
    });
});

for (const status of [401, 200]) {
    test("BC2 suppresses provider text from unusable summary diagnostics HTTP " + status, async t => {
        const dir = mkdtempSync(join(tmpdir(), "bc2-no-summary-dump-"));
        const saved = { ACP_DUMP_DIR: process.env.ACP_DUMP_DIR, BILI_DUMP_4XX: process.env.BILI_DUMP_4XX };
        t.after(() => {
            for (const [k, v] of Object.entries(saved)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
            if (!readdirSync(dir).length) rmdirSync(dir);
        });
        process.env.ACP_DUMP_DIR = dir;
        process.env.BILI_DUMP_4XX = "1";
        const payload = "PRIVATE_UPSTREAM_TEXT Bearer PRIVATE_UPSTREAM_TOKEN";
        await withUpstream((res) => res.writeHead(status).end(payload), async (url, attempts) => {
            const f = fixture(url);
            f.deps.overflowInput = 8000;
            f.deps.priceCandidate = () => true;
            const result = await withWireBudget(
                () => ({ input: 100, limits: { window: 6000, output: 100, margin: 0 } }),
                () => underPreflightBudget(() => preflightCompress(f.deps, f.messages)),
            );
            assert.ok(attempts() > 0 && attempts() <= 4);
            assert.equal(result.compressedRanges, 0);
            assert.equal(f.session.state.blocks.length, 0);
            assert.deepEqual(readdirSync(dir), []);
            const diagnostics = f.logs.join("\n") + JSON.stringify(result.failure);
            assert.ok(!diagnostics.includes("PRIVATE_UPSTREAM"), "summary text leaked to diagnostics");
            if (status === 401) {
                assert.equal(result.failure?.status, 401);
                assert.equal(result.failure?.retryable, false);
                assert.equal(attempts(), 1);
            }
        });
    });
}
