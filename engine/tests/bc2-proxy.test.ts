import { postPluginFixture } from "./plugin-http-fixture.js";
import { EgressInvariantFaultError } from "../src/storage/egress-record.js";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { readFileSync } from "node:fs";
import { recordEgressReply } from "../src/server/egress-lane-io.js";
import { bindUsageSession, deploymentCapacity } from "../src/bc2/wire-budget.js";
import { judgeInboundOutbound, _setInvariantJudgeForTest, type JudgeVerdict } from "../src/invariant-judge.js";
import { summaryPool } from "../src/bc2/compression/async-compaction.js";
import { strict as assert } from "node:assert";
import test from "node:test";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createCore, defaultConfig } from "acp-kernel";
import { deriveCanonicalMessageId } from "acp-kernel/wire";
import { executeSearchContextTarget } from "../src/decompress-shared.js";
import type { ProxyOptions } from "../src/config.js";
import { createByteBpeCounter, createContextOrchestrator } from "../src/index.js";
import { _setForTest as registry } from "../src/registry.js";
import {
    acquireInFlight, getSession, listSessions, memoryReport, pendingFoldUsage, recoverPendingSession,
    releaseInFlight, withSessionLock, _resetSessionsForTest,
} from "../src/session.js";
import { getStore, _resetStoreForTest } from "../src/persist.js";
import { estimateRawBodyTokens } from "../src/preflight.js";

process.env.NODE_ENV = "test";

function options(origin: string) {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: origin,
        routes: { [origin]: { models: { "bc2-test": { context: 524288 } } } },
        modelContextLimit: 524288,
        kernelConfig: defaultConfig(524288),
        compress: { injectTool: true, injectNudge: true },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        promptCache: { routing: "auto" },
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions;
}

async function waitForQueue(ready: () => boolean) {
    const until = performance.now() + 3000;
    while (!ready()) {
        assert.ok(performance.now() < until, "session queue did not reach expected state");
        await new Promise(resolve => setTimeout(resolve, 2));
    }
}

test("BC2 session queue skips disconnected requests and releases before upstream I/O", { timeout: 15000 }, async t => {
    _resetSessionsForTest();
    _resetStoreForTest();
    registry({});
    const sent: string[] = [];
    let unblock!: () => void;
    const both = new Promise<void>(resolve => { unblock = resolve; });
    const provider = createServer(async (req, res) => {
        const parts: Buffer[] = [];
        for await (const chunk of req) parts.push(chunk);
        sent.push(Buffer.concat(parts).toString());
        if (sent.length === 2) unblock();
        await both;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "ok", model: "bc2-test", object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 90, completion_tokens: 1 } }));
    });
    t.after(() => {
        unblock();
        provider.close();
        provider.closeAllConnections();
        _resetStoreForTest();
        _resetSessionsForTest();
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const origin = "http://127.0.0.1:" + (provider.address() as AddressInfo).port;
    const endpoint = origin + "/v1/chat/completions";
    const app = createContextOrchestrator([{ endpoint, wire: "openai", model: "bc2-test", revision: "queue",
        window: 262144, maxInput: 262144, maxOutput: 32768, margin: 0, count: () => ({ upper: 1024 }) }]);
    const proxy = await app.listen(options(origin));
    await once(proxy, "listening");
    t.after(() => { proxy.close(); proxy.closeAllConnections(); });
    const address = "http://127.0.0.1:" + (proxy.address() as AddressInfo).port + "/bili/" + endpoint;
    const resident = getSession("queue-cancel");
    const post = (content: string, signal = AbortSignal.timeout(6000)) => fetch(address, {
        method: "POST", headers: { "content-type": "application/json", "x-acp-session": resident.id },
        body: JSON.stringify({ model: "bc2-test", stream: false, max_tokens: 1024, messages: [{ role: "user", content }] }),
        signal,
    });
    let first!: Promise<Response>;
    await withSessionLock(resident, async () => {
        const before = resident.lockChain;
        const abort = new AbortController();
        const closed = new Promise<void>(resolve => {
            proxy.on("request", function observe(req, res) {
                if (req.headers["x-acp-session"] !== resident.id) return;
                proxy.off("request", observe);
                res.once("close", resolve);
            });
        });
        const cancelled = post("CANCELLED_QUEUED", abort.signal);
        await waitForQueue(() => resident.inFlight === 1 && resident.lockChain !== before);
        assert.equal(resident.metadata.rawInputTokens, undefined);
        abort.abort();
        await assert.rejects(cancelled, { name: "AbortError" });
        await closed;
        // A cancelled waiter must unpin now, without letting its successor
        // jump past this still-active holder.
        await waitForQueue(() => resident.inFlight === 0);
        assert.ok(!resident.legacyForkChecked);
        const afterCancel = resident.lockChain;
        first = post("LIVE_FIRST");
        await waitForQueue(() => resident.inFlight === 1 && resident.lockChain !== afterCancel);
        assert.equal(resident.metadata.rawInputTokens, undefined);
        assert.equal(resident.stats.requests, 0);
        assert.equal(sent.length, 0);
    });
    await waitForQueue(() => sent.length === 1);
    assert.ok(resident.legacyForkChecked);
    const replies = await Promise.all([first, post("LIVE_SECOND")]);
    for (const reply of replies) {
        assert.equal(reply.status, 200);
        await reply.text();
    }
    assert.equal(sent.length, 2);
    assert.ok(sent[0].includes("LIVE_FIRST") && sent[1].includes("LIVE_SECOND"));
    await waitForQueue(() => resident.inFlight === 0);
    assert.equal(getSession(resident.id), resident);
});

test("BC2 proxy blocks te_0 at the final send and preserves a concurrent valid session", async (t) => {
    _resetStoreForTest();
    registry({});
    let invalidate: (() => void) | undefined;
    let summaryOverride: string | undefined;
    const liveSummaries: number[] = [];
    const seen: string[] = [];
    const provider = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const part of req) chunks.push(part);
        const wire = Buffer.concat(chunks).toString();
        if (wire.includes("TASK: The conversation segment below")) liveSummaries.push(app.summaryStats?.running ?? 0);
        if (wire.includes("TASK: The conversation segment below") && invalidate) {
            invalidate();
            invalidate = undefined;
        }
        seen.push(wire);
        if (wire.includes("TE_0_CANARY") || wire.length > 1044480) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(
                JSON.stringify({
                    error: {
                        message: "The input (362186 tokens) is longer than the model's context length (262144 tokens)",
                    },
                }),
            );
            return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
            JSON.stringify({
                model: "bc2-test",
                object: "chat.completion",
                id: "ok",
                choices: [
                    {
                        index: 0,
                        message: {
                            role: "assistant",
                            content: wire.includes("TASK: The conversation segment below")
                                ? (summaryOverride ?? "summary of sealed material ".repeat(10))
                                : "accepted",
                        },
                        finish_reason: "stop",
                    },
                ],
                usage: { prompt_tokens: 120, completion_tokens: 3 },
            }),
        );
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    t.after(() => {
        provider.close();
        provider.closeAllConnections();
    });
    const origin = "http://127.0.0.1:" + (provider.address() as AddressInfo).port;
    const endpoint = origin + "/v1/chat/completions";
    const metered: string[] = [];
    const app = createContextOrchestrator([
        {
            endpoint,
            wire: "openai",
            model: "bc2-test",
            revision: "fixture",
            window: 262144,
            maxOutput: 32768,
            maxInput: 262144,
            margin: 0,
            count: (body) => {
                metered.push(body);
                if (body.includes("UNKNOWN_BOUND")) return null;
                return {
                    upper:
                        body.includes("TE_0_CANARY") || body.includes("FLAT_SUMMARY_PRICE") || body.length > 1044480
                            ? 362186
                            : Math.ceil(body.length / 4),
                };
            },
        },
    ]);
    await assert.rejects(app.listen({ ...options(origin), host: "0.0.0.0" }), /SCOPE_DENIED/);
    const proxy = await app.listen(options(origin));
    await once(proxy, "listening");
    t.after(() => {
        proxy.close();
        proxy.closeAllConnections();
        _resetStoreForTest();
    });
    const address = "http://127.0.0.1:" + (proxy.address() as AddressInfo).port + "/bili/" + endpoint;
    async function post(content: string) {
        const r = await fetch(address, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "bc2-" + content },
            body: JSON.stringify({
                model: "bc2-test",
                stream: false,
                max_tokens: 1024,
                messages: [{ role: "user", content }],
            }),
        });
        return { status: r.status, body: await r.text(), retry: r.headers.get("x-bili-retryable") };
    }
    const [large, valid, unknown] = await Promise.all([post("TE_0_CANARY"), post("small"), post("UNKNOWN_BOUND")]);
    assert.equal(valid.status, 200, valid.body);
    assert.ok(valid.body.includes("accepted"));
    assert.equal(seen.length, 1);
    assert.ok(metered.includes(seen[0]));
    for (const result of [large, unknown]) {
        assert.equal(result.status, 413);
        assert.equal(result.retry, "false");
        assert.equal(JSON.parse(result.body).error.code, "BUDGET_EXCEEDED");
        assert.doesNotMatch(result.body, /CANARY|UNKNOWN_BOUND/);
    }

    const messages = Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user",
        content: "ORIGINAL_" + i + "_" + "a".repeat(112000),
    }));
    messages.push({ role: "user", content: "TAIL_8536" });
    const reply = await fetch(address, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": "bc2-foldable" },
        body: JSON.stringify({ model: "bc2-test", stream: false, max_tokens: 1024, messages }),
    });
    const result = await reply.text();
    assert.equal(reply.status, 200, result);
    const sent = seen.slice(1);
    const main = sent.filter((w) => !w.includes("TASK: The conversation segment below"));
    assert.equal(main.length, 1);
    assert.ok(sent.length >= 2 && sent.length <= 5);
    assert.ok(sent.every((w) => w.length <= 1044480 && metered.includes(w)));
    assert.deepEqual(liveSummaries, Array(sent.length - 1).fill(1));
    assert.equal(app.summaryStats.jobs, 0);
    assert.ok(main[0].includes("TAIL_8536"));
    assert.ok(main[0].includes("summary of sealed material"));

    const session = listSessions().find((s) => s.id.includes("bc2-foldable"));
    assert.ok(session);
    // Same range ids and bytes, but another writer advances the revision
    // while the first summary is outstanding.
    for (const mode of ["epoch", "identity", "ledger"]) {
        const idConflict = "bc2-conflict-" + mode;
        const beforeConflict = seen.length;
        invalidate = () => {
            const s = listSessions().find((s) => s.id.includes(idConflict));
            assert.ok(s);
            if (mode === "epoch") s.revisionEpoch = (s.revisionEpoch ?? 0) + 1;
            if (mode === "identity") s.state = structuredClone(s.state);
            if (mode === "ledger") {
                const store = getStore().egressOpLogStore();
                assert.ok(store);
                const seq = store.egressStateMaxSeq(s.id);
                assert.ok(
                    recordEgressReply(
                        s.id,
                        [{ id: "late-reply", role: "assistant", contentType: "text", text: "competing append" }],
                        undefined,
                        store,
                    ),
                );
                assert.ok(store.egressStateMaxSeq(s.id) > seq);
            }
        };
        const conflict = await fetch(address, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": idConflict },
            body: JSON.stringify({
                model: "bc2-test",
                stream: false,
                max_tokens: 1024,
                messages: messages.map((m) => ({ ...m, content: m.content.replace("ORIGINAL", "CONFLICT_" + mode) })),
            }),
            signal: AbortSignal.timeout(32000),
        });
        const details = await conflict.text();
        assert.equal(conflict.status, 409, details.slice(0, 120));
        assert.equal(JSON.parse(details).error.code, "STALE_REVISION");
        assert.doesNotMatch(details, /CONFLICT_/);
        assert.equal(listSessions().find((s) => s.id.includes(idConflict))?.state.blocks.length, 0);
        assert.equal(app.summaryStats.jobs, 0);
        assert.ok(
            seen.length > beforeConflict &&
                seen.slice(beforeConflict).every((w) => w.includes("TASK: The conversation segment below")),
        );
        if (mode === "ledger") {
            const s = listSessions().find((s) => s.id.includes(idConflict))!;
            assert.ok(
                getStore()
                    .egressOpLogStore()
                    ?.egressStateView(s.id)
                    .some((r) => r.bytes.includes("competing append")),
            );
        }
    }
    for (const forged of ["m99999", "b99999", "credential"]) {
        const label = "bc2-forged-" + forged;
        const before = seen.length;
        summaryOverride = (forged === "credential" ? "Bearer PRIVATE_PROVIDER_TEXT " : "PRIVATE_PROVIDER_TEXT cites [" + forged + "] ") +
            "invented material ".repeat(8);
        const invalid = await fetch(address, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": label },
            body: JSON.stringify({ model: "bc2-test", stream: false, max_tokens: 1024, messages }),
            signal: AbortSignal.timeout(32000),
        });
        summaryOverride = undefined;
        const problem = await invalid.text();
        assert.equal(invalid.status, 502);
        assert.equal(JSON.parse(problem).error.code, "INTEGRITY_ERROR");
        assert.equal(JSON.parse(problem).error.retryable, false);
        assert.doesNotMatch(problem, /PRIVATE_PROVIDER_TEXT|99999|ORIGINAL_/);
        const calls = seen.slice(before);
        assert.ok(calls.length > 0 && calls.length <= 4);
        assert.ok(calls.every((w) => w.includes("TASK: The conversation segment below")));
        const original = listSessions().find((s) => s.id.includes(label))!;
        assert.equal(original.state.blocks.length, 0);
        assert.equal(original.stats.compressCreditTokens, 0);
        assert.equal(original.blockContents.size, 0);
        assert.equal(app.summaryStats.jobs, 0);
        t.diagnostic(JSON.stringify({
            invalidSummary: forged === "credential" ? forged : forged[0] === "m" ? "message" : "block",
            status: invalid.status, code: JSON.parse(problem).error.code, calls: calls.length,
            sends: calls.filter((w) => !w.includes("TASK: The conversation segment below")).length,
            blocks: original.state.blocks.length, jobs: app.summaryStats.jobs,
        }));
    }
    const sentBeforePlateau = seen.length;
    const flat = await fetch(address, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": "bc2-flat-summary" },
        body: JSON.stringify({
            model: "bc2-test", stream: false, max_tokens: 1024,
            messages: [...messages.slice(0, -1), { role: "user", content: "FLAT_SUMMARY_PRICE" }],
        }),
        signal: AbortSignal.timeout(32000),
    });
    const details = await flat.text();
    assert.equal(flat.status, 413, details.slice(0, 120));
    assert.equal(JSON.parse(details).error.code, "BUDGET_EXCEEDED");
    assert.doesNotMatch(details, /ORIGINAL_|FLAT_SUMMARY_PRICE/);
    const attempted = seen.slice(sentBeforePlateau);
    assert.ok(attempted.length > 0 && attempted.length <= 4);
    assert.ok(attempted.every((w) => w.includes("TASK: The conversation segment below")));
    const refused = listSessions().find((s) => s.id.includes("bc2-flat-summary"));
    assert.ok(refused);
    assert.equal(refused.state.blocks.length, 0);
    assert.equal(refused.stats.compressCreditTokens, 0);
    assert.equal(refused.blockContents.size, 0);
    assert.equal(app.summaryStats.jobs, 0);
    t.diagnostic(JSON.stringify({ flatSummary: flat.status, calls: attempted.length, blocks: refused.state.blocks.length }));
    const refs = session.state.messageRefs.byRaw;
    const folded = session.state.blocks.flatMap((b) =>
        b.effectiveMessageIds.map((id) => messages[Number(refs[id].slice(1)) - 1]),
    );
    assert.ok(folded.length > 0);
    const originals = [...session.blockContents.values()].map((b) => b.full.text);
    for (const m of folded)
        assert.ok(
            originals.some((text) => text.includes(m.content)),
            m.content.slice(0, 20),
        );
    assert.equal((await getStore().flushSessionNow(session)).ok, true);
    _resetSessionsForTest();
    const restored = await getStore().loadReadOnlyAsync(session.id, session.meta);
    assert.ok(restored, "durable session");
    const cold: typeof session.state.messageRefs = restored.state.messageRefs;
    for (const [id, ref] of Object.entries(refs)) {
        if (cold.byRaw[id] !== undefined || cold.byRef[ref] !== undefined) {
            assert.equal(cold.byRaw[id], ref);
            assert.equal(cold.byRef[ref], id);
        } else assert.ok(session.state.blocks.some((b) => b.effectiveMessageIds.includes(id)));
    }
    const history = getStore()
        .egressOpLogStore()
        ?.egressStateViewAt(session.id, messages.length + 1);
    assert.ok(history);
    for (const [i, m] of messages.entries()) {
        const original = history.find((r) => r.rid === i + 1);
        assert.ok(original?.bytes.includes(m.content), "missing durable original " + i);
    }
    const archived = [...restored.blockContents.values()].map((b) => b.full.text);
    for (const m of folded)
        assert.ok(
            archived.some((text) => text.includes(m.content)),
            m.content.slice(0, 20),
        );
});

test("Chat, Responses, Messages and generateContent meter the exact outbound JSON after prepare", async (t) => {
    _resetStoreForTest();
    registry({});
    const seen: string[] = [];
    const provider = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        seen.push(Buffer.concat(chunks).toString());
        const text = "confirmed";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
            JSON.stringify(
                req.url?.includes("generateContent")
                    ? {
                          candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
                          usageMetadata: {
                              promptTokenCount: 8000,
                              cachedContentTokenCount: 5000,
                              candidatesTokenCount: 2,
                          },
                      }
                    : req.url?.includes("messages")
                      ? {
                            id: "msg_1",
                            type: "message",
                            role: "assistant",
                            model: "bc2-test",
                            content: [{ type: "text", text }],
                            stop_reason: "end_turn",
                            usage: {
                                input_tokens: 3000,
                                cache_read_input_tokens: 4500,
                                cache_creation_input_tokens: 500,
                                output_tokens: 2,
                            },
                        }
                      : req.url?.includes("chat/completions")
                        ? {
                              id: "chat_1",
                              object: "chat.completion",
                              model: "bc2-test",
                              choices: [
                                  { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
                              ],
                              usage: {
                                  prompt_tokens: 8000,
                                  prompt_tokens_details: { cached_tokens: 5000 },
                                  completion_tokens: 2,
                              },
                          }
                        : {
                              id: "resp_1",
                              object: "response",
                              model: "bc2-test",
                              status: "completed",
                              output: [
                                  { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
                              ],
                              usage: {
                                  input_tokens: 8000,
                                  input_tokens_details: { cached_tokens: 5000 },
                                  output_tokens: 2,
                              },
                          },
            ),
        );
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    t.after(() => {
        provider.close();
        provider.closeAllConnections();
    });
    const origin = "http://127.0.0.1:" + (provider.address() as AddressInfo).port;
    const cases = [
        {
            wire: "openai",
            path: "/v1/chat/completions",
            request: (text: string) => ({
                model: "bc2-test",
                messages: [{ role: "user", content: text }],
                max_tokens: 512,
                stream: false,
            }),
        },
        {
            wire: "responses",
            path: "/v1/responses",
            request: (text: string) => ({
                model: "bc2-test",
                input: [{ role: "user", content: text }],
                max_output_tokens: 512,
                stream: false,
            }),
        },
        {
            wire: "anthropic",
            path: "/v1/messages",
            request: (text: string) => ({
                model: "bc2-test",
                messages: [{ role: "user", content: text }],
                max_tokens: 512,
                stream: false,
            }),
        },
        {
            wire: "google",
            path: "/v1beta/models/bc2-test:generateContent",
            request: (text: string) => ({
                contents: [{ role: "user", parts: [{ text }] }],
                generationConfig: { maxOutputTokens: 512 },
            }),
        },
    ] as const;
    const measured = new Set<string>();
    const cacheScope = {};
    const app = createContextOrchestrator(
        cases.map(({ wire, path }) => ({
            endpoint: origin + path,
            wire,
            model: "bc2-test",
            revision: "test",
            window: 262144,
            maxOutput: 32768,
            maxInput: 262144,
            margin: 32,
            count: (body: string) => {
                measured.add(body);
                return {
                    upper: body.includes("TE_0_CANARY") ? 362186 : 5000,
                    textEstimate: 4500,
                    textOnly: true as const,
                };
            },
        })),
        { providerCacheMetrics: { currentScope: () => cacheScope } },
    );
    const proxy = await app.listen(options(origin));
    await once(proxy, "listening");
    t.after(() => {
        proxy.close();
        proxy.closeAllConnections();
        _resetStoreForTest();
    });
    await t.test("screen the entire decoded conversation on a large pf resend", async () => {
        const previous = process.env.BILI_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK;
        process.env.BILI_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK = "1";
        try {
            const chat = cases[0];
            const body = JSON.stringify({
                ...chat.request("x".repeat(1048576) + " Bearer PRIVATE_INGRESS_CANARY"),
                prompt_cache_key: "bc2-large-resend",
            });
            const r = await fetch("http://127.0.0.1:" + (proxy.address() as AddressInfo).port + chat.path, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bili-pf-count": "1", "x-acp-session": "bc2-large-resend" },
                body,
            });
            const text = await r.text();
            assert.equal(r.status, 403);
            assert.equal(JSON.parse(text).error.code, "SCOPE_DENIED");
            assert.doesNotMatch(text, /PRIVATE_INGRESS_CANARY/);
            assert.equal(measured.size, 0);
            assert.equal(seen.length, 0);
            assert.ok(!listSessions().some((s) => s.id.includes("bc2-large-resend")));
        } finally {
            if (previous === undefined) delete process.env.BILI_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK;
            else process.env.BILI_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK = previous;
        }
    });
    for (const { wire, path, request } of cases)
        await t.test(wire + " stops before forwarding on an egress invariant fault", async (child) => {
            const store = getStore().egressOpLogStore();
            assert.ok(store);
            const before = seen.length;
            const trap = child.mock.method(store, "egressAppendFold", () => {
                throw new EgressInvariantFaultError("fixture fault");
            });
            const r = await fetch("http://127.0.0.1:" + (proxy.address() as AddressInfo).port + "/bili/" + origin + path, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": "bc2-invariant-" + wire },
                body: JSON.stringify(request("original must stay local")),
            });
            const detail = await r.text();
            child.diagnostic(JSON.stringify({ InvariantFault: wire, status: r.status, sends: seen.length-before }));
            assert.ok(trap.mock.callCount() > 0);
            assert.equal(r.status, 500);
            assert.equal(JSON.parse(detail).error.type, "egress_invariant_fault");
            assert.equal(seen.length, before);
        });
    for (const { wire, path, request } of cases)
        await t.test(wire, async () => {
            for (const [text, status] of [
                ["TE_0_CANARY", 413],
                ["Bearer PRIVATE_INGRESS_CANARY", 403],
                ["東京 🧪", 200],
            ] as const) {
                const before = seen.length;
                const r = await fetch(
                    "http://127.0.0.1:" + (proxy.address() as AddressInfo).port + "/bili/" + origin + path,
                    {
                        method: "POST",
                        headers: { "content-type": "application/json", "x-acp-session": "bc2-" + wire + status },
                        body: JSON.stringify(request(text)),
                    },
                );
                const result = await r.text();
                assert.equal(r.status, status, result.slice(0, 200));
                assert.equal(seen.length, before + Number(status === 200));
                if (status === 200) {
                    assert.ok(result.includes("confirmed"));
                    assert.ok(measured.has(seen[before]));
                    assert.ok(seen[before].includes(text));
                    const session = listSessions().find((s) => s.id.includes("bc2-" + wire + status));
                    assert.ok(session);
                    const reading = app.run(() => {
                        bindUsageSession(session);
                        return deploymentCapacity(() => origin + path, seen[before]);
                    });
                    assert.equal(reading?.input, 8000, wire + " total includes cached input exactly once");
                    assert.equal(reading?.forecast, 8000);
                } else if (status === 403) {
                    assert.equal(JSON.parse(result).error.code, "SCOPE_DENIED");
                    assert.doesNotMatch(result, /PRIVATE_INGRESS_CANARY/);
                    assert.ok(!listSessions().some((s) => s.id.includes("bc2-" + wire + status)));
                    assert.ok(!Array.from(measured).some((value) => value.includes("PRIVATE_INGRESS_CANARY")));
                } else assert.equal(JSON.parse(result).error.code, "BUDGET_EXCEEDED");
            }
        });
    const cache = app.providerCacheStats!;
    t.diagnostic(JSON.stringify({ providerStats: cache }));
    assert.equal(cache.attempts, 4);
    assert.equal(cache.first, 4);
    assert.equal(cache.receipts, 4);
    assert.equal(cache.inputTokens, 32000);
    assert.equal(cache.inputWithReadReport, 32000);
    assert.equal(cache.readReports, 4);
    assert.equal(cache.readHits, 4);
    assert.equal(cache.readTokens, 19500);
    assert.equal(cache.writeReports, 1);
    assert.equal(cache.writeTokens, 500);
});

// The Chat case below also exercises staged conflicts, retries and continuation.
// On each other protocol, verify the real send and the archived inputs at scale.
for (const wire of ["responses", "anthropic", "google"] as const) {
    test("#8536 backlog on " + wire + " preserves original history across restart", { timeout: 40000 }, async (t) => {
        _resetSessionsForTest();
        _resetStoreForTest();
        registry({});
        const previous = process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST;
        const controller = new AbortController();
        const leases: Promise<(() => void) | null>[] = [];
        const verdicts: JudgeVerdict[] = [];
        _setInvariantJudgeForTest(true, (v) => verdicts.push(v));
        t.after(async () => {
            _setInvariantJudgeForTest(false);
            controller.abort();
            for (const lease of leases) (await lease)?.();
            if (previous === undefined) delete process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST;
            else process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST = previous;
            _resetSessionsForTest();
            _resetStoreForTest();
            assert.equal(summaryPool.stats.jobs, 0);
        });
        const sid = "backlog-" + wire;
        const queue = (session: string, id: string, tokens: number) =>
            summaryPool.acquire({ scope: "preflight", session, id, tokens, bytes: 4 * tokens }, controller.signal);
        leases.push(queue(sid, "first", 50000));
        for (let pending = 1035318 - 50000; pending > 0; pending -= 50000)
            assert.equal(await queue(sid, String(pending), Math.min(pending, 50000)), null);
        for (let i = 0; i < 3; i++) leases.push(queue("fill-" + i, "other", 50000));
        assert.deepEqual(summaryPool.stats, { jobs: 4, tokens: 200000, bytes: 800000, running: 2 });

        const messages = Array.from({ length: 120 }, (_, i) => ({
            role: i % 2 ? "assistant" : "user",
            content: "SEALED_" + i + "_" + "a".repeat(45833),
        }));
        messages.push({ role: "user", content: "PRESERVE_FINAL_TURN" });
        const model = "bc2-test";
        const body = JSON.stringify(
            wire === "google"
                ? {
                      contents: messages.map((m) => ({
                          role: m.role === "assistant" ? "model" : "user",
                          parts: [{ text: m.content }],
                      })),
                      generationConfig: { maxOutputTokens: 1024 },
                  }
                : wire === "responses"
                  ? {
                        model,
                        stream: false,
                        max_output_tokens: 1024,
                        input: messages.map((m, i) => ({ ...m, type: "message", id: "msg_" + i })),
                    }
                  : { model, stream: false, max_tokens: 1024, messages },
        );
        assert.ok(Buffer.byteLength(body) >= 5500000);
        const sent: string[] = [];
        // Simulate deployment readings on either side of the input limit.
        // The fixed-price control must reject even a visibly smaller body.
        const count = (text: string) =>
            Buffer.byteLength(text) > 1044480 || text.includes("FIXED_BATCH_COST") ? 362186 : 230401;
        const provider = createServer(async (req, res) => {
            const parts = [];
            for await (const chunk of req) parts.push(chunk);
            const payload = Buffer.concat(parts).toString();
            sent.push(payload);
            const input = count(payload);
            const text = "accepted";
            res.writeHead(input + 1024 > 262144 ? 400 : 200, { "content-type": "application/json" });
            res.end(
                JSON.stringify(
                    wire === "google"
                        ? {
                              candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
                              usageMetadata: { promptTokenCount: input, candidatesTokenCount: 2 },
                          }
                        : wire === "responses"
                          ? {
                                id: "resp_test",
                                object: "response",
                                model,
                                status: "completed",
                                output: [
                                    { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
                                ],
                                usage: { input_tokens: input, output_tokens: 2 },
                            }
                          : {
                                id: "msg_test",
                                type: "message",
                                role: "assistant",
                                model,
                                stop_reason: "end_turn",
                                content: [{ type: "text", text }],
                                usage: { input_tokens: input, output_tokens: 2 },
                            },
                ),
            );
        });
        provider.listen(0, "127.0.0.1");
        await once(provider, "listening");
        t.after(() => {
            provider.close();
            provider.closeAllConnections();
        });
        const origin = "http://127.0.0.1:" + (provider.address() as AddressInfo).port;
        const endpoint =
            origin +
            (wire === "google"
                ? "/v1beta/models/bc2-test:generateContent"
                : wire === "responses"
                  ? "/v1/responses"
                  : "/v1/messages");
        let projected: string | undefined;
        let sourceSeq: number | undefined;
        const readings: number[] = [];
        const app = createContextOrchestrator([
            {
                endpoint,
                wire,
                model,
                revision: "backlog",
                window: 262144,
                maxInput: 262144,
                maxOutput: 32768,
                margin: 0,
                count(text) {
                    const upper = count(text);
                    readings.push(upper);
                    if (readings.length === 1) sourceSeq = getStore().egressOpLogStore()?.egressStateMaxSeq(sid);
                    if (text.includes("deterministic digest")) projected ??= text;
                    return { upper };
                },
            },
        ]);
        const proxy = await app.listen(options(origin));
        await once(proxy, "listening");
        t.after(() => {
            proxy.close();
            proxy.closeAllConnections();
        });
        const url = "http://127.0.0.1:" + (proxy.address() as AddressInfo).port + "/bili/" + endpoint;
        const send = (id: string, value: string) =>
            fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": id },
                body: value,
                signal: AbortSignal.timeout(32000),
            });
        process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST = "1";
        const denied = await send("plateau-" + sid, body.replace("PRESERVE_FINAL_TURN", "FIXED_BATCH_COST"));
        const reason = await denied.text();
        assert.equal(denied.status, 413);
        assert.doesNotMatch(reason, /SEALED_|FIXED_BATCH_COST/);
        assert.match(reason, /BUDGET_EXCEEDED/);
        assert.equal(sent.length, 0);
        assert.ok(projected?.includes("FIXED_BATCH_COST"));
        const unchanged = listSessions().find((s) => s.id === "plateau-" + sid);
        assert.ok(unchanged);
        assert.equal(unchanged.state.blocks.length, 0);
        assert.deepEqual(readings, [362186, 362186]);
        readings.length = 0;
        verdicts.length = 0;
        projected = undefined;
        const response = await send(sid, body);
        const result = await response.text();
        t.diagnostic(
            JSON.stringify({
                wire,
                bytes: Buffer.byteLength(body),
                status: response.status,
                readings,
                sends: sent.length,
            }),
        );
        assert.equal(response.status, 200, result.slice(0, 120));
        assert.equal(sent.length, 1);
        assert.ok(readings.includes(362186) && count(sent[0]) + 1024 <= 262144);
        assert.ok(sent[0].includes("PRESERVE_FINAL_TURN") && projected === sent[0]);
        assert.equal(summaryPool.stats.jobs, 4);
        assert.ok(verdicts.length && verdicts.every((v) => v.ok));
        const session = listSessions().find((s) => s.id === sid);
        assert.ok(session?.state.blocks.length);
        assert.equal(session.stats.lastInputTokens, 230401);
        const expected = session.state.blocks.map((b) => b.blockId);
        assert.ok(expected.length > 32 && expected.length <= 4 * 32);
        assert.equal(new Set(expected).size, expected.length);
        assert.equal((await getStore().flushSessionNow(session)).ok, true);
        _resetSessionsForTest();
        _resetStoreForTest();
        const cold = await getStore().loadReadOnlyAsync(session.id, session.meta);
        assert.deepEqual(
            cold?.state.blocks.map((b) => b.blockId),
            expected,
        );
        const db = getStore().egressOpLogStore()!;
        assert.equal(db.egressUsageRows(unchanged.id).filter((r) => r.rowType === "F").length, 0);
        assert.deepEqual(
            db
                .egressUsageRows(session.id)
                .filter((r) => r.rowType === "F")
                .map((r) => JSON.parse(r.payloadText).bid),
            expected,
        );
        assert.ok(sourceSeq);
        const history = db.egressStateViewAt(session.id, sourceSeq);
        assert.ok(history);
        assert.equal(history.filter((r) => r.rid !== undefined && r.rid > 0).length, messages.length);
        for (const [i, m] of messages.entries()) {
            const row = history.find((r) => r.rid === i + 1);
            assert.ok(row);
            const archived = JSON.parse(row.bytes);
            if (wire === "responses") assert.equal(row.msgid, "msg_" + i);
            assert.equal(archived.role, m.role);
            const label = /^<acp tokens="[^"]+" type="text">(m[0-9]+)<\/acp>\n/.exec(archived.text);
            if (label) assert.equal(label[1], "m" + String(i + 1).padStart(5, "0"));
            assert.ok(archived.text.slice(label?.[0].length ?? 0) === m.content, "lost source " + i);
        }
        t.diagnostic(
            JSON.stringify({
                wire,
                folds: expected.length,
                bytesSent: Buffer.byteLength(sent[0]),
                verified: messages.length,
            }),
        );
    });
}

test("#8536: 5.5 MB history and 1035318 pending tokens survive a full summary pool", { timeout: 40000 }, async (t) => {
    _resetSessionsForTest();
    _resetStoreForTest();
    registry({});
    const verdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => verdicts.push(v));
    t.after(() => _setInvariantJudgeForTest(false));
    const previous = process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST;
    process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST = "1";
    const controller = new AbortController();
    const leases: Promise<(() => void) | null>[] = [];
    t.after(async () => {
        controller.abort();
        for (const lease of leases) (await lease)?.();
        assert.equal(summaryPool.stats.jobs, 0);
        if (previous === undefined) delete process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST;
        else process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST = previous;
        _resetStoreForTest();
        _resetSessionsForTest();
    });
    const admission = (session: string, id: string, tokens: number) =>
        summaryPool.acquire({ scope: "preflight", session, id, tokens, bytes: tokens * 4 }, controller.signal);
    const sid = "bc2-backlog";
    leases.push(admission(sid, "first", 50000));
    let refused = 0;
    for (let remaining = 1035318 - 50000; remaining > 0; remaining -= 50000) {
        const tokens = Math.min(50000, remaining);
        assert.equal(await admission(sid, String(remaining), tokens), null);
        refused += tokens;
    }
    assert.equal(refused, 985318);
    for (let i = 0; i < 3; i++) leases.push(admission("other" + i, "fill", 50000));
    assert.deepEqual(summaryPool.stats, { jobs: 4, tokens: 200000, bytes: 800000, running: 2 });
    const messages = Array.from({ length: 120 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user",
        content: "SEALED_" + i + "_" + "a".repeat(45833),
    }));
    messages.push({ role: "user", content: "PRESERVE_FINAL_TURN" });
    const count = (s: string) =>
        s.includes("FIXED_BATCH_COST") || Buffer.byteLength(s) > 1044480
            ? 362186
            : s.includes("PRESERVE_FINAL_TURN") && !s.includes("NEW_TAIL")
              ? 230401
              : Math.ceil(Buffer.byteLength(s) / 4);
    const sent: string[] = [];
    const provider = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const part of req) chunks.push(part);
        const wire = Buffer.concat(chunks).toString();
        sent.push(wire);
        const input = count(wire);
        const overflow = input + 1024 > 262144;
        res.writeHead(overflow ? 400 : 200, { "content-type": "application/json" });
        res.end(
            JSON.stringify(
                overflow
                    ? {
                          error: {
                              message:
                                  "The input (362186 tokens) is longer than the model's context length (262144 tokens)",
                          },
                      }
                    : {
                          id: "ok",
                          model: "bc2-test",
                          object: "chat.completion",
                          choices: [
                              { index: 0, message: { role: "assistant", content: "accepted" }, finish_reason: "stop" },
                          ],
                          usage: { prompt_tokens: input, completion_tokens: 3 },
                      },
            ),
        );
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    t.after(() => {
        provider.close();
        provider.closeAllConnections();
    });
    const origin = "http://127.0.0.1:" + (provider.address() as AddressInfo).port;
    const endpoint = origin + "/v1/chat/completions";
    const readings: number[] = [];
    let projected: string | undefined;
    let injectStale = false;
    let injected = false;
    const app = createContextOrchestrator([
        {
            endpoint,
            wire: "openai",
            model: "bc2-test",
            revision: "synthetic",
            window: 262144,
            maxOutput: 32768,
            maxInput: 262144,
            margin: 0,
            count: (wire) => {
                const upper = count(wire);
                if (wire.includes("deterministic digest") && !projected) {
                    projected = wire;
                    if (injectStale) {
                        const live = listSessions().find((s) => s.id.includes("bc2-batch-stale"));
                        if (live && live.state.blocks.length === 0) {
                            live.revisionEpoch = (live.revisionEpoch ?? 0) + 1;
                            injected = true;
                        }
                    }
                }
                readings.push(upper);
                return { upper };
            },
        },
    ]);
    const proxy = await app.listen(options(origin));
    await once(proxy, "listening");
    t.after(() => {
        proxy.close();
        proxy.closeAllConnections();
    });
    const body = JSON.stringify({ model: "bc2-test", stream: false, max_tokens: 1024, messages });
    assert.ok(Buffer.byteLength(body) >= 5500000);
    const url = "http://127.0.0.1:" + (proxy.address() as AddressInfo).port + "/bili/" + endpoint;
    process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST = "0";
    const control = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": "no-digest" },
        body,
        signal: AbortSignal.timeout(32000),
    });
    assert.equal(control.status, 502);
    assert.equal(((await control.json()) as { error: { code: string } }).error.code, "preflight_compress_failed");
    assert.equal(sent.length, 0);
    assert.equal(listSessions().find((s) => s.id.includes("no-digest"))?.state.blocks.length, 0);
    readings.length = 0;
    process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST = "1";
    const plateau = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": "bc2-plateau" },
        body: body.replace("PRESERVE_FINAL_TURN", "FIXED_BATCH_COST"),
        signal: AbortSignal.timeout(32000),
    });
    const rejected = await plateau.text();
    assert.equal(plateau.status, 413);
    assert.equal(JSON.parse(rejected).error.code, "BUDGET_EXCEEDED");
    assert.doesNotMatch(rejected, /SEALED_|FIXED_BATCH_COST/);
    assert.equal(sent.length, 0);
    const unchanged = listSessions().find((s) => s.id.includes("bc2-plateau"));
    assert.ok(unchanged);
    assert.equal(unchanged.state.blocks.length, 0);
    assert.equal(unchanged.stats.compressCreditTokens, 0);
    assert.equal(unchanged.blockContents.size, 0);
    assert.equal(unchanged.lastCompress, undefined);
    const foldEvents = (id: string) => {
        const store = getStore().egressOpLogStore();
        assert.ok(store);
        return store.egressUsageRows(id).filter(row => row.rowType === "F").map(row => JSON.parse(row.payloadText).bid);
    };
    assert.deepEqual(foldEvents(unchanged.id), []);
    assert.ok(projected?.includes("FIXED_BATCH_COST"));
    t.diagnostic(JSON.stringify({ plateau: readings, blocks: unchanged.state.blocks.length }));
    assert.ok(readings.length >= 2 && readings.every((n) => n === 362186));
    readings.length = 0;
    projected = undefined;
    injectStale = true;
    const stale = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": "bc2-batch-stale" },
        body,
        signal: AbortSignal.timeout(32000),
    });
    const conflict = await stale.text();
    assert.ok(injected);
    assert.equal(stale.status, 409);
    assert.equal(JSON.parse(conflict).error.code, "STALE_REVISION");
    assert.doesNotMatch(conflict, /SEALED_|PRESERVE_FINAL_TURN/);
    const changed = listSessions().find((s) => s.id.includes("bc2-batch-stale"));
    assert.ok(changed);
    assert.equal(changed.state.blocks.length, 0);
    assert.equal(changed.stats.compressCreditTokens, 0);
    assert.equal(changed.blockContents.size, 0);
    assert.deepEqual(foldEvents(changed.id), []);
    t.diagnostic(JSON.stringify({ stagedConflict: stale.status, blocks: changed.state.blocks.length, sends: sent.length }));
    assert.equal(sent.length, 0);
    injectStale = false;
    projected = undefined;
    readings.length = 0;
    const reply = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": sid },
        body,
        signal: AbortSignal.timeout(32000),
    });
    const result = await reply.text();
    assert.ok(readings.includes(362186));
    assert.equal(sent.filter((w) => count(w) + 1024 > 262144).length, 0);
    assert.equal(reply.status, 200, result.slice(0, 200));
    assert.equal(sent.length, 1);
    assert.ok(sent[0].includes("PRESERVE_FINAL_TURN"));
    assert.ok(projected === sent[0], "the staged batch and the sent body differ");
    assert.equal(summaryPool.stats.jobs, 4);
    const session = listSessions().find((s) => s.id.includes(sid));
    assert.ok(session?.state.blocks.length);
    assert.equal((await getStore().flushSessionNow(session)).ok, true);
    const expectedFolds = session.state.blocks.map(b => b.blockId);
    assert.deepEqual(foldEvents(session.id), expectedFolds);
    const history = getStore()
        .egressOpLogStore()
        ?.egressStateViewAt(session.id, messages.length + 1);
    assert.ok(history);
    for (const [i, m] of messages.entries()) {
        const original = history.find((row) => row.rid === i + 1);
        assert.ok(original);
        const archived = JSON.parse(original.bytes);
        const label = /^<acp tokens="[^"]+" type="text">(m[0-9]+)<\/acp>\n/.exec(archived.text);
        if (label) assert.equal(label[1], "m" + String(i + 1).padStart(5, "0"));
        assert.equal(archived.text.slice(label?.[0].length ?? 0) === m.content, true, "lost original " + i);
        assert.equal(archived.role, m.role);
    }
    t.diagnostic(
        JSON.stringify({
            bytes: Buffer.byteLength(body),
            input: readings[0],
            folds: session.state.blocks.length,
            forwardedInput: count(sent[0]),
            projectedBytes: Buffer.byteLength(sent[0]),
            verified: messages.length,
        }),
    );

    assert.ok(verdicts.length);
    assert.ok(
        verdicts.every((v) => v.ok),
        JSON.stringify(verdicts.map((v) => v.violations[0]?.kind)),
    );
    verdicts.length = 0;
    const folds = session.state.stats.compressionCount;
    assert.ok(folds > 0);
    assert.equal(session.stats.lastInputTokens, 230401);
    const additions = Array.from({ length: 24 }, (_, i) => ({
        role: i % 2 ? "user" : "assistant",
        content: "ADDED_" + i + "_" + "b".repeat(45833),
    }));
    additions.push({ role: "user", content: "NEW_TAIL" });
    const replay = JSON.stringify({
        model: "bc2-test",
        stream: false,
        max_tokens: 1024,
        messages: [...messages, ...additions],
    });
    readings.length = 0;
    const second = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": sid },
        body: replay,
        signal: AbortSignal.timeout(32000),
    });
    const secondText = await second.text();
    const rows = getStore().egressOpLogStore()?.egressStateView(session.id);
    const added = rows?.filter((r) => r.bytes.includes("ADDED_"));
    t.diagnostic(
        JSON.stringify({
            folds,
            usage: session.stats.lastInputTokens,
            readings,
            rows: rows?.length,
            added: added?.length,
        }),
    );
    assert.ok(added);
    for (const row of added) {
        const msg = JSON.parse(row.bytes);
        const ref = "m" + String(row.rid).padStart(5, "0");
        assert.equal(session.state.messageRefs.byRaw[msg.id], ref);
        assert.equal(session.state.messageRefs.byRef[ref], msg.id);
        const tag = /^<acp [^>]+>(m[0-9]+)<\/acp>\n/.exec(msg.text);
        if (tag) assert.equal(tag[1], ref);
    }
    assert.equal(second.status, 200, secondText.slice(0, 160));
    assert.equal(verdicts.length, 1);
    const v = verdicts[0];
    t.diagnostic(
        JSON.stringify({ ok: v.ok, matched: v.matched, total: v.total, covered: v.covered, exempt: v.exempt }),
    );
    assert.ok(v.ok, JSON.stringify(v.violations.slice(0, 2)));
    assert.ok((v.exempt?.truncate ?? 0) > 0);
    assert.equal(session.state.stats.compressionCount, folds);
    assert.ok(readings.includes(362186));
    assert.equal(sent.length, 2);
    assert.ok(sent[1].includes("NEW_TAIL"));
    assert.ok(sent[1].includes("[truncated for context space]"));
    assert.ok(count(sent[1]) + 1024 <= 262144);
    assert.equal(added?.length, 24);
    // The host judge can exempt the server-rendered prefix. Check every
    // appended text independently, including those in that prefix.
    const wireMessages = (JSON.parse(sent[1]).messages as { role: string; content: string }[]).filter(
        (m) => typeof m.content === "string" && m.content.includes("ADDED_"),
    );
    assert.equal(wireMessages.length, 24);
    const raw = added.map((row) => JSON.parse(row.bytes));
    const witness = judgeInboundOutbound(
        raw,
        wireMessages.map((m, i) => ({ ...raw[i], role: m.role, text: m.content })),
    );
    assert.ok(witness.ok, JSON.stringify(witness.violations.slice(0, 2)));
    assert.equal(witness.matched, 24);
    assert.ok((witness.exempt?.truncate ?? 0) > 0);
    t.diagnostic(JSON.stringify({ appended: witness.matched, clipped: witness.exempt?.truncate }));

    for (const [i, m] of additions.slice(0, -1).entries())
        assert.ok(added?.[i].bytes.includes(m.content), "missing appended original " + i);

    assert.equal((await getStore().flushSessionNow(session)).ok, true);
    _resetSessionsForTest();
    _resetStoreForTest();
    const cold = await getStore().loadReadOnlyAsync(session.id, session.meta);
    assert.ok(cold);
    assert.deepEqual(foldEvents(cold.id), expectedFolds);
    assert.deepEqual(cold.state.blocks.map(b => b.blockId), expectedFolds);
    t.diagnostic(JSON.stringify({usageBatch: expectedFolds.length, afterRestart: foldEvents(cold.id).length,
        flat: foldEvents(unchanged.id).length, stale: foldEvents(changed.id).length}));
    // #841 on the current SQLite-only schema. Read from the actual
    // egress history, without the legacy fixture's JSON or full DDL.
    const search = getStore().loadStateForSearch(session.id);
    assert.ok(search);
    assert.ok(search.blocks.length > 0);
    const core = createCore();
    const beforeRefs = structuredClone(cold.state.messageRefs);
    const calls = t.mock.method(getStore().egressOpLogStore()!, "archivedSearchRefs");
    const lookup = (target: NonNullable<typeof session>, query: string) => app.run(() => {
        bindUsageSession(target);
        return executeSearchContextTarget({ query }, core, target.id, target.state, {
            session: target, messages: [], config: defaultConfig(262144), log: () => {},
        });
    });
    for (const query of ["deterministic", "no_such_literal_BC2_20261213"]) {
        const direct = lookup(session, query);
        const afterRestart = lookup(cold, query);
        assert.equal(afterRestart.text === direct.text, true, "cold lexical result must be byte-identical");
        assert.match(direct.text, query === "deterministic" ? /^Found / : /^\[No blocks matched /);
    }
    assert.equal(calls.mock.callCount(), 1, "only the cold hit needs historical rows");
    // The local batch covers the former gaps too. Verify every recovered
    // pointer against the pre-fold ledger, including its original ordinal.
    const wanted = new Set(cold.state.blocks.flatMap(b => b.effectiveMessageIds));
    const archivedRefs = new Map<string, string>();
    for (const row of history) {
        if (row.rid === 0) continue; // System prompt, stored as plain text.
        const raw = JSON.parse(row.bytes).id;
        if (wanted.has(raw)) archivedRefs.set(raw, "m" + String(row.rid).padStart(5, "0"));
    }
    assert.equal(archivedRefs.size, 100);
    // The first user turn remains a live anchor after reopening.
    const anchor = JSON.parse(history.find(r => r.rid === 1)!.bytes).id;
    assert.equal(beforeRefs.byRaw[anchor], "m00001");
    assert.ok(archivedRefs.delete(anchor));
    assert.deepEqual(calls.mock.calls[0].arguments[1], new Set(archivedRefs.keys()));
    assert.deepEqual(calls.mock.calls[0].result, archivedRefs);
    calls.mock.restore();
    assert.deepEqual(cold.state.messageRefs, beforeRefs);
    assert.equal(getStore().hasPending(session.id), false);
    t.diagnostic(JSON.stringify({ coldSearchBlocks: search.blocks.length, exact: true, noMatch: true }));
    const persisted = getStore().egressOpLogStore()?.egressStateView(session.id);
    assert.ok(persisted);
    for (const row of added) {
        const msg = JSON.parse(row.bytes);
        const ref = "m" + String(row.rid).padStart(5, "0");
        assert.equal(cold.state.messageRefs.byRaw[msg.id], ref);
        assert.equal(cold.state.messageRefs.byRef[ref], msg.id);
        assert.equal(persisted.find((r) => r.rid === row.rid)?.bytes === row.bytes, true);
    }
    // Leave one token of global headroom. It cannot cover the measured
    // summary, even though a one-token saturation probe now passes.
    (await leases[0])?.();
    leases.push(admission("other-partial", "tail", 49999));
    assert.equal(summaryPool.stats.tokens, 199999);
    assert.equal(summaryPool.saturated("preflight", "bc2-partial"), false);
    const beforePartial = sent.length;
    process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST = "0";
    const denied = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": "no-partial-digest" },
        body,
        signal: AbortSignal.timeout(32000),
    });
    const error = (await denied.json()) as { error: { code: string } };
    assert.equal(denied.status, 502);
    assert.equal(error.error.code, "preflight_compress_failed");
    assert.equal(sent.length, beforePartial);
    assert.equal(listSessions().find((s) => s.id.includes("no-partial-digest"))?.state.blocks.length, 0);
    process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST = "1";
    readings.length = 0;
    projected = undefined;
    const partial = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": "bc2-partial" },
        body,
        signal: AbortSignal.timeout(32000),
    });
    const details = await partial.text();
    t.diagnostic(
        JSON.stringify({
            spareTokens: 1,
            sentBytes: Buffer.byteLength(sent.at(-1) ?? ""),
            status: partial.status,
            readings: readings.slice(0, 8),
            sends: sent.length - beforePartial,
        }),
    );
    assert.equal(partial.status, 200, details.slice(0, 120));
    assert.ok(readings.some((n) => n > 1 && n <= 50000));
    assert.equal(sent.length, beforePartial + 1);
    assert.ok(projected === sent.at(-1), "partial admission changed the projected batch");
    assert.ok(sent.at(-1)?.includes("PRESERVE_FINAL_TURN"));
    assert.ok(!sent.at(-1)?.includes("TASK: The conversation segment below"));
    assert.ok(count(sent.at(-1)!) + 1024 <= 262144);
    assert.equal(summaryPool.stats.tokens, 199999);
    const recovered = listSessions().find((s) => s.id.includes("bc2-partial"));
    assert.ok(recovered?.state.blocks.length);
    const rowsBeforeFold = getStore()
        .egressOpLogStore()
        ?.egressStateViewAt(recovered.id, messages.length + 1);
    assert.ok(rowsBeforeFold);
    for (const [i, m] of messages.entries()) {
        const original = rowsBeforeFold.find((row) => row.rid === i + 1);
        assert.ok(original?.bytes.includes(m.content), "lost partial-admission source " + i);
    }
});

test(
    "BC2 preflight timeout answers a connected client and releases the summary lease",
    { timeout: 10000 },
    async (t) => {
        _resetStoreForTest();
        _resetSessionsForTest();
        registry({});
        let summaries = 0,
            main = 0;
        let forwarded = "";
        const provider = createServer(async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const part of req) chunks.push(part);
            if (Buffer.concat(chunks).toString().includes("TASK: The conversation segment below")) {
                summaries++;
                // Hold the POST open until cancellation.
                return;
            }
            main++;
            forwarded = Buffer.concat(chunks).toString();
            res.setHeader("content-type", "application/json");
            res.end(
                JSON.stringify({
                    model: "bc2-test",
                    object: "chat.completion",
                    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
                }),
            );
        });
        provider.listen(0, "127.0.0.1");
        await once(provider, "listening");
        t.after(() => {
            provider.close();
            provider.closeAllConnections();
        });
        const origin = "http://127.0.0.1:" + (provider.address() as AddressInfo).port;
        const endpoint = origin + "/v1/chat/completions";
        const app = createContextOrchestrator(
            [
                {
                    endpoint,
                    wire: "openai",
                    model: "bc2-test",
                    revision: "timeout",
                    window: 262144,
                    maxOutput: 32768,
                    maxInput: 262144,
                    margin: 0,
                    count: (body) => ({ upper: body.length > 1044480 ? 362186 : Math.ceil(body.length / 4) }),
                },
            ],
            { preflightTimeoutMs: 1500 },
        );
        const proxy = await app.listen(options(origin));
        await once(proxy, "listening");
        t.after(() => {
            proxy.close();
            proxy.closeAllConnections();
            _resetStoreForTest();
            _resetSessionsForTest();
        });
        const address = "http://127.0.0.1:" + (proxy.address() as AddressInfo).port + "/bili/" + endpoint;
        const messages = Array.from({ length: 12 }, (_, i) => ({
            role: i % 2 ? "assistant" : "user",
            content: "PRIVATE_TIMEOUT_" + i + "_" + "a".repeat(112000),
        }));
        messages.push({ role: "user", content: "tail" });
        const reply = await fetch(address, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "bc2-timeout" },
            body: JSON.stringify({ model: "bc2-test", stream: false, max_tokens: 1024, messages }),
            signal: AbortSignal.timeout(4500),
        });
        const details = await reply.text();
        assert.equal(reply.status, 504, details.slice(0, 120));
        assert.equal(JSON.parse(details).error.code, "BUDGET_EXCEEDED");
        assert.equal(JSON.parse(details).error.retryable, false);
        assert.doesNotMatch(details, /PRIVATE_TIMEOUT/);
        assert.equal(main, 0);
        assert.equal(summaries, 1);
        assert.equal(app.summaryStats.jobs, 0);
        const session = listSessions().find((s) => s.id.includes("bc2-timeout"));
        assert.ok(session);
        assert.equal(session.state.blocks.length, 0);
        assert.equal(session.stats.preflightRuns, 1);
        const store = getStore().egressOpLogStore();
        assert.ok(store);
        const seq = store.egressStateMaxSeq(session.id);
        const retry = await fetch(address, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "bc2-timeout" },
            body: JSON.stringify({ model: "bc2-test", stream: false, max_tokens: 1024, messages }),
            signal: AbortSignal.timeout(4500),
        });
        await retry.text();
        // The next client request may fit through upstream emergency
        // rendering. Its one-shot rule still forbids a second summary.
        assert.equal(retry.status, 200);
        assert.equal(summaries, 1);
        assert.equal(main, 1);
        assert.ok(forwarded.length > 0 && forwarded.length <= 1044480);
        const sent = JSON.parse(forwarded).messages.filter((m: { role: string }) => m.role !== "system");
        assert.equal(sent.length, messages.length);
        assert.equal((await getStore().flushSessionNow(session)).ok, true);
        _resetSessionsForTest();
        _resetStoreForTest();
        const reopened = getStore().egressOpLogStore();
        assert.ok(reopened);
        const archived = reopened.egressStateViewAt(session.id, seq);
        for (const [i, m] of messages.entries()) {
            const row = archived.find((r) => r.rid === i + 1);
            assert.ok(row);
            const original = JSON.parse(row.bytes);
            const label = /^<acp tokens="[^"]+" type="text">(m[0-9]+)<\/acp>\n/.exec(original.text);
            if (label) assert.equal(label[1], "m" + String(i + 1).padStart(5, "0"));
            assert.equal(original.role, m.role);
            assert.ok(original.text.slice(label?.[0].length ?? 0) === m.content, "lost source " + i);
        }
        const retained = messages.length;
        const clipped = sent.filter((m: { content: string }) => m.content.includes("truncat")).length;
        t.diagnostic(JSON.stringify({ bytes: Buffer.byteLength(forwarded), clipped, retained, seq }));
        assert.ok(clipped > 0);
        for (const [i, m] of messages.entries()) {
            assert.equal(sent[i].role, m.role);
            assert.ok(sent[i].content.includes(i < 12 ? "PRIVATE_TIMEOUT_" + i + "_" : m.content));
        }
        assert.equal(session.state.blocks.length, 0);
    },
);

test(
    "measured BPE overflow starts recovery even when the ordinary local text estimate fits",
    // Four serial protocol suites share the provider. Bound each independently
    // so setup and the previous protocols cannot consume the next one's time.
    { timeout: 90000 },
    async (t) => {
        _resetSessionsForTest();
        const limits = memoryReport().pool;
        t.after(() => _resetSessionsForTest(limits.maxSessions, limits.budgetBytes));
        _resetStoreForTest();
        registry({});
        const previous = process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST;
        process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST = "1";
        const ctrl = new AbortController();
        const leases = Array.from({ length: 4 }, (_, i) =>
            summaryPool.acquire(
                { scope: "preflight", session: "fixture" + i, id: "busy", tokens: 50000, bytes: 50000 },
                ctrl.signal,
            ),
        );
        t.after(async () => {
            ctrl.abort();
            for (const lease of leases) (await lease)?.();
            if (previous === undefined) delete process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST;
            else process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST = previous;
            _resetStoreForTest();
            _resetSessionsForTest();
            assert.equal(summaryPool.stats.jobs, 0);
        });
        const read = (name: string) => readFileSync(new URL("./fixtures/bc2-bpe/" + name, import.meta.url), "utf8");
        // This local provider consumes the canonical JSON literally as its text
        // prompt. Production chat deployments need their own validated template.
        const count = createByteBpeCounter({
            artifact: read("tokenizer.json"),
            sha256: JSON.parse(read("counts.json")).sha256,
            revision: "literal",
            render: (body) => body,
        });
        const received: string[] = [];
        const provider = createServer(async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const part of req) chunks.push(part);
            const wire = Buffer.concat(chunks).toString();
            received.push(wire);
            const tokens = count(wire)?.upper ?? Infinity;
            res.writeHead(tokens + 1024 > 262144 ? 413 : 200, { "content-type": "application/json" });
            res.end(
                JSON.stringify(
                    req.url?.includes("generateContent")
                        ? {
                              candidates: [
                                  { content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" },
                              ],
                              usageMetadata: { promptTokenCount: tokens, candidatesTokenCount: 1 },
                          }
                        : req.url?.includes("messages")
                          ? {
                                id: "msg_1",
                                type: "message",
                                role: "assistant",
                                model: "bc2-test",
                                content: [{ type: "text", text: "ok" }],
                                stop_reason: "end_turn",
                                usage: { input_tokens: tokens, output_tokens: 1 },
                            }
                          : req.url?.includes("responses")
                            ? {
                                  id: "resp_1",
                                  object: "response",
                                  model: "bc2-test",
                                  status: "completed",
                                  output: [
                                      {
                                          type: "message",
                                          role: "assistant",
                                          content: [{ type: "output_text", text: "ok" }],
                                      },
                                  ],
                                  usage: { input_tokens: tokens, output_tokens: 1 },
                              }
                            : {
                                  model: "bc2-test",
                                  object: "chat.completion",
                                  choices: [
                                      {
                                          index: 0,
                                          message: { role: "assistant", content: "ok" },
                                          finish_reason: "stop",
                                      },
                                  ],
                                  usage: { prompt_tokens: tokens, completion_tokens: 1 },
                              },
                ),
            );
        });
        provider.listen(0, "127.0.0.1");
        await once(provider, "listening");
        t.after(() => {
            provider.close();
            provider.closeAllConnections();
        });
        const origin = "http://127.0.0.1:" + (provider.address() as AddressInfo).port;
        const cases = [
            ["openai", "/v1/chat/completions"],
            ["anthropic", "/v1/messages"],
            ["google", "/v1beta/models/bc2-test:generateContent"],
            ["responses", "/v1/responses"],
        ] as const;
        const samples: string[] = [];
        let activeId = "";
        let sourceSeq: number | undefined;
        const readings: number[] = [];
        const app = createContextOrchestrator(
            cases.flatMap(([wire, path]) => [path, "/alternate" + path].map(destination => ({
                endpoint: origin + destination,
                wire,
                model: "bc2-test",
                revision: "literal",
                window: 262144,
                maxOutput: 32768,
                maxInput: 262144,
                margin: 0,
                count: (body: string) => {
                    if (samples.length === 0) {
                        const current = listSessions().find((s) => s.id.includes(activeId));
                        if (current) sourceSeq = getStore().egressOpLogStore()?.egressStateMaxSeq(current.id);
                    }
                    samples.push(body);
                    // A fixed minimum charge simulates no measurable
                    // progress across the rebuilt wire.
                    const measured =
                        activeId.endsWith("-23000") && samples.length > 1
                            ? null
                            : body.includes("PLATEAU_KEEP")
                              ? { upper: 310400 }
                              : count(body);
                    readings.push(measured?.upper ?? Infinity);
                    return measured;
                },
            }))),
        );
        const proxy = await app.listen(options(origin));
        await once(proxy, "listening");
        t.after(() => {
            proxy.close();
            proxy.closeAllConnections();
        });
        for (const [wire, path] of cases)
            await t.test(wire, { timeout: 20000 }, async (lane) => {
                lane.after(() => _resetSessionsForTest(limits.maxSessions, limits.budgetBytes));
                const endpoint = origin + path;
                const address = "http://127.0.0.1:" + (proxy.address() as AddressInfo).port + "/bili/" + endpoint;
                for (const size of [6000, 22000, 28000, 24000, 23000]) {
                    const sessionId = "bc2-literal-" + wire + "-" + size;
                    const messages = Array.from({ length: 12 }, (_, i) => ({
                        role: i % 2 ? "assistant" : "user",
                        content: "SOURCE_" + i + "_" + "z".repeat(size),
                    }));
                    messages.push({ role: "user", content: size === 24000 ? "PLATEAU_KEEP" : "LAST_UNTOUCHED" });
                    const encode = (messages: { role: string; content: string }[]) => JSON.stringify(
                        wire === "google"
                            ? {
                                  contents: messages.map(({ role, content }) => ({
                                      role: role === "assistant" ? "model" : "user",
                                      parts: [{ text: content }],
                                  })),
                                  generationConfig: { maxOutputTokens: 1024 },
                              }
                            : wire === "responses"
                              ? {
                                    model: "bc2-test",
                                    stream: false,
                                    max_output_tokens: 1024,
                                    input: messages.map(({ role, content }) => ({
                                        type: "message",
                                        role,
                                        content: [
                                            {
                                                type: role === "assistant" ? "output_text" : "input_text",
                                                text: content,
                                            },
                                        ],
                                    })),
                                }
                              : { model: "bc2-test", stream: false, max_tokens: 1024, messages },
                    );
                    const body = encode(messages);
                    for (const scenario of size === 22000 ? [
                        "retry", "edited", "block", "conflict", "append", "retain", "warm", "warmReply", "lateReply", "lateBlock",
                    ] : []) {
                        const conflict = scenario !== "retry";
                        if (!conflict) _resetSessionsForTest(1);
                        const retain = scenario === "retain";
                        const append = scenario === "append" || retain || scenario === "warmReply";
                        const store = getStore().egressOpLogStore();
                        assert.ok(store);
                        const { db } = store as unknown as {db: import("../src/storage/driver.js").SqliteDatabase};
                        const failedId = "bc2-" + scenario + "-" + wire;
                        const pre = received.length;
                        const post = (payload = body, ids?: string, destination = address) => fetch(destination, {
                            method: "POST",
                            headers: { "content-type": "application/json", "x-acp-session": failedId, ...(ids && { "x-bili-msg-ids": ids }) },
                            body: payload,
                            signal: AbortSignal.timeout(8000),
                        });
                        activeId = failedId;
                        samples.length = 0;
                        sourceSeq = undefined;
                        db.exec("CREATE TEMP TRIGGER stop_usage BEFORE INSERT ON egress_usage WHEN NEW.row_type = 'F' BEGIN SELECT RAISE(ABORT,'PRIVATE_SQL_DETAIL'); END");
                        try {
                            const firstRequest = async () => {
                                if (conflict) return post();
                                const resident = getSession(failedId);
                                let first!: Promise<Response>, second!: Promise<Response>;
                                const originalCost = estimateRawBodyTokens(JSON.parse(body));
                                await withSessionLock(resident, async () => {
                                    const start = resident.lockChain;
                                    first = post();
                                    await waitForQueue(() => resident.inFlight === 1 && start !== resident.lockChain);
                                    const firstLock = resident.lockChain;
                                    second = post(encode([{ role: "user", content: "PRIVATE_QUEUED" }]));
                                    await waitForQueue(() => resident.inFlight === 2 && firstLock !== resident.lockChain);
                                    assert.equal(pendingFoldUsage(resident), undefined);
                                });
                                const [failed, other] = await Promise.all([first, second]);
                                const detail = await other.text();
                                t.diagnostic(JSON.stringify({ queued: wire, status: other.status, originalCost,
                                    after: resident.metadata.rawInputTokens, sends: received.length - pre }));
                                assert.equal(other.status, 500);
                                assert.equal(JSON.parse(detail).error.code, "STALE_REVISION");
                                assert.doesNotMatch(detail, /PRIVATE_|SOURCE_|bc2-retry/);
                                assert.equal(resident.metadata.rawInputTokens, originalCost);
                                assert.equal(resident.inFlight, 0);
                                return failed;
                            };
                            const failed = await firstRequest();
                            const reason = await failed.text();
                            const target = listSessions().find(s => s.id.includes(failedId));
                            assert.ok(target);
                            const blocks = store.egressBlockView(target.id).size;
                            const usage = store.egressUsageRows(target.id).length;
                            t.diagnostic(JSON.stringify({ usageFailure: wire, status: failed.status, sends: received.length-pre, blocks, usage }));
                            assert.equal(failed.status,500);
                            assert.equal(JSON.parse(reason).error.type,"egress_invariant_fault");
                            assert.equal(JSON.parse(reason).error.code, undefined);
                            assert.doesNotMatch(reason,/PRIVATE_SQL_DETAIL|SOURCE_/);
                            assert.equal(received.length,pre);
                            assert.equal(blocks,0);
                            assert.equal(usage,0);
                            assert.equal(store.egressStateMaxSeq(target.id),sourceSeq);
                            if (!conflict) {
                                const receipt = pendingFoldUsage(target);
                                const again = await post();
                                const detail = await again.text();
                                assert.equal(again.status, 500);
                                assert.equal(JSON.parse(detail).error.code, undefined);
                                assert.doesNotMatch(detail, /PRIVATE_|SOURCE_/);
                                assert.ok(receipt && pendingFoldUsage(target) === receipt);
                                assert.equal(await recoverPendingSession(target, receipt, receipt.batch), null);
                                assert.equal(received.length, pre);
                            }
                        } finally {
                            db.exec("DROP TRIGGER stop_usage");
                        }
                        if (conflict) {
                            const live = listSessions().find(s => s.id.includes(failedId));
                            assert.ok(live && sourceSeq);
                            // A second view wins the writer lock. Even identical bytes at
                            // a newer revision cannot authorize the pending group.
                            const reply = "NEWER_ASSISTANT_REPLY";
                            const replyId = deriveCanonicalMessageId("assistant", "text", reply);
                            const prior = store.egressStateView(live.id);
                            const blockId = "b00001";
                            const covered: string[] = [1, 2].map(rid => JSON.parse(prior.find(r => r.rid === rid)!.bytes).id);
                            assert.ok(covered.every(id => typeof id === "string" && id.length));
                            const snapshot = {
                                tier: 1, startMsgid: covered[0], startSeq: 1, endMsgid: covered[1], endSeq: 2,
                                supersedesBlockId: null, active: true, reaped: false,
                                one: JSON.stringify({ text: "WINNER_ONE", count: 2 }),
                                full: JSON.stringify({ text: "PRIVATE_BLOCK", count: 2 }),
                                block: {
                                    blockId, tier: 1 as const, runId: "winner", summary: "WINNING_SUMMARY",
                                    directMessageIds: covered, effectiveMessageIds: covered, directBlockIds: [],
                                    compressedTokens: 11000, createdAt: Date.now(), survivedCount: 0,
                                    generation: "young" as const, active: true,
                                },
                            };
                            const receipt = pendingFoldUsage(live);
                            assert.ok(receipt);
                            const resident = (s = live) => ({
                                epoch: s.revisionEpoch, state: s.state, stats: s.stats, meta: s.meta, metadata: s.metadata,
                                blocks: [...s.blockContents], batch: pendingFoldUsage(s)?.batch,
                                lastCompress: s.lastCompress, pendingLedgerAlign: s.pendingLedgerAlign,
                                contentStore: s.contentStore, contentStoreDirty: s.contentStoreDirty,
                            });
                            const before = structuredClone(resident());
                            const blockOnly = scenario === "block";
                            let queued: Promise<Response> | undefined;
                            if (blockOnly) {
                                await withSessionLock(live, async () => {
                                    const start = live.lockChain;
                                    queued = post();
                                    await waitForQueue(() => live.inFlight === 1 && start !== live.lockChain);
                                    store.egressBlockAppendOps(live.id, [{ type: "I", blockId, snapshot }], "{}", Date.now());
                                });
                            } else if (append) {
                                assert.ok(recordEgressReply(live.id,
                                    [{ id: replyId, role: "assistant", contentType: "text", text: reply }], undefined, store));
                            } else {
                                const row = store.egressStateView(live.id).find(r => r.rid === 1);
                                assert.ok(row);
                                const bytes = scenario === "edited" ? row.bytes.replace("SOURCE_0_", "EDITED_0_") : row.bytes;
                                if (scenario === "edited") assert.ok(bytes !== row.bytes);
                                store.egressAppendTurn(live.id, [{ type: "U", rid: 1, msgid: row.msgid, bytes }], sourceSeq, Date.now());
                            }
                            const second = store.egressStateView(live.id);
                            const winner = store.egressStateMaxSeq(live.id);
                            assert.equal(winner, blockOnly ? sourceSeq : sourceSeq + 1);
                            const winningBlocks = store.egressBlockView(live.id);
                            const winningBlockSeq = store.egressBlockMaxSeq(live.id);
                            assert.equal(winningBlocks.size, blockOnly ? 1 : 0);
                            const refusal = await (queued ?? post());
                            const reason = await refusal.text();
                            const after = structuredClone(resident());
                            const changed = (Object.keys(before) as (keyof typeof before)[]).filter(
                                key => !isDeepStrictEqual(before[key], after[key]));
                            t.diagnostic(JSON.stringify({ hot: wire, scenario, changed, code: JSON.parse(reason).error.code,
                                sends: received.length - pre, held: pendingFoldUsage(live) === receipt }));
                            assert.deepEqual(changed, []);
                            assert.ok(pendingFoldUsage(live) === receipt);
                            assert.ok(getSession(live.id) === live);
                            assert.equal(live.inFlight, 0);
                            assert.equal(JSON.parse(reason).error.code, "STALE_REVISION");
                            assert.equal(JSON.parse(reason).error.retryable, false);
                            assert.equal(refusal.status, 500);
                            assert.equal(refusal.headers.get("x-bili-egress"), "invariant");
                            assert.equal(JSON.parse(reason).error.type, "egress_invariant_fault");
                            assert.doesNotMatch(reason, /PRIVATE_|SOURCE_|NEWER_ASSISTANT_REPLY|bc2-(conflict|append|retain|block)/);
                            assert.equal(received.length, pre);
                            assert.equal(store.egressStateMaxSeq(live.id), winner);
                            assert.equal(store.egressBlockMaxSeq(live.id), winningBlockSeq);
                            assert.deepEqual(store.egressBlockView(live.id), winningBlocks);
                            assert.equal(store.egressUsageRows(live.id).length, 0);
                            if (scenario === "edited") {
                                assert.ok(!await recoverPendingSession(live, receipt, { baseSeq: winner, blockSeq: winningBlockSeq }));
                                assert.ok(getSession(live.id) === live && pendingFoldUsage(live) === receipt);
                                assert.ok(isDeepStrictEqual(structuredClone(resident()), before));
                                assert.deepEqual(store.egressStateView(live.id), second);
                                _resetSessionsForTest();
                                continue;
                            }
                            const late = scenario === "lateBlock" || scenario === "lateReply";
                            if (blockOnly || scenario === "warm" || scenario === "warmReply" || late) {
                                const expected = { baseSeq: winner, blockSeq: winningBlockSeq };
                                live.metadata.localNote = "PRIVATE_LOCAL";
                                const saved = structuredClone(resident());
                                const recover = () => recoverPendingSession(live, receipt, expected);
                                assert.equal(await recoverPendingSession(live, { ...receipt }, expected), null);
                                assert.equal(await recoverPendingSession(live, receipt, { ...expected, blockSeq: winningBlockSeq + 1 }), null);
                                await withSessionLock(live, async () => assert.equal(await recover(), null));
                                acquireInFlight(live);
                                try { assert.equal(await recover(), null); }
                                finally { releaseInFlight(live); }
                                const pending = lane.mock.method(getStore(), "hasPending", () => true);
                                try { assert.equal(await recover(), null); }
                                finally { pending.mock.restore(); }
                                if (scenario === "warm" && wire === "openai") {
                                    db.exec("SAVEPOINT oversized_replay");
                                    try {
                                        db.prepare("UPDATE egress_flow SET payload = zeroblob(16777217) WHERE session_id = ? AND op_seq = 1").run(live.id);
                                        const replay = lane.mock.method(store, "egressStateViewAt");
                                        try {
                                            assert.ok(!await recover());
                                            assert.equal(replay.mock.callCount(), 0);
                                        } finally { replay.mock.restore(); }
                                    } finally { db.exec("ROLLBACK TO oversized_replay; RELEASE oversized_replay"); }
                                }
                                assert.ok(getSession(live.id) === live);
                                const result = await recover();
                                assert.ok(result && result.previous === live);
                                assert.ok(getSession(live.id) === result.current && result.current !== live);
                                assert.ok(pendingFoldUsage(live) === receipt);
                                assert.equal(pendingFoldUsage(result.current), undefined);
                                const refs = Object.entries(live.state.messageRefs.byRef);
                                assert.ok(refs.length >= messages.length);
                                assert.ok(refs.every(([ref, raw]) => result.current.state.messageRefs.byRef[ref] === raw));
                                assert.equal(result.current.metadata.localNote, undefined);
                                assert.ok(isDeepStrictEqual(structuredClone(resident()), saved));
                                assert.equal(await recover(), null);
                                assert.equal(getStore().flushSync(live), false);
                                assert.throws(() => getStore().scheduleSave(live), /detached/);
                                assert.throws(() => acquireInFlight(live), /detached/);
                                await assert.rejects(getStore().writeNow(live), /detached/);
                                await assert.rejects(withSessionLock(live, () => undefined), /detached/);
                                assert.equal(getStore().egressOpLogStore(), store);
                                assert.equal(received.length, pre);
                                assert.equal(store.egressStateMaxSeq(live.id), winner);
                                assert.equal(store.egressBlockMaxSeq(live.id), winningBlockSeq);
                                if (late) {
                                    const current = result.current;
                                    const original = structuredClone(resident(current));
                                    let attempt!: Promise<Response>;
                                    await withSessionLock(current, async () => {
                                        const start = current.lockChain;
                                        attempt = post();
                                        await waitForQueue(() => current.inFlight === 1 && start !== current.lockChain);
                                        if (scenario === "lateBlock")
                                            store.egressBlockAppendOps(live.id, [{ type: "I", blockId, snapshot }], "{}", Date.now());
                                        else assert.ok(recordEgressReply(live.id,
                                            [{ id: replyId, role: "assistant", contentType: "text", text: reply }], undefined, store));
                                    });
                                    const durable = store.egressStateView(live.id);
                                    const response = await attempt;
                                    const detail = await response.text();
                                    assert.equal(response.status, 500);
                                    assert.equal(JSON.parse(detail).error.code, "STALE_REVISION");
                                    assert.equal(JSON.parse(detail).error.retryable, false);
                                    assert.doesNotMatch(detail, /PRIVATE_|SOURCE_|NEWER_ASSISTANT_REPLY|bc2-late/);
                                    assert.equal(received.length, pre);
                                    assert.equal(store.egressStateMaxSeq(live.id), winner + Number(scenario === "lateReply"));
                                    assert.equal(store.egressBlockMaxSeq(live.id), winningBlockSeq + Number(scenario === "lateBlock"));
                                    assert.deepEqual(store.egressStateView(live.id), durable);
                                    if (scenario === "lateBlock") assert.equal(store.egressBlockView(live.id).get(blockId)?.full, snapshot.full);
                                    else assert.ok(durable.some(r => r.bytes.includes(reply)));
                                    assert.equal(store.egressUsageRows(live.id).length, 0);
                                    assert.ok(isDeepStrictEqual(structuredClone(resident()), saved));
                                    assert.equal(current.inFlight, 0);
                                    const next = structuredClone(resident(current));
                                    const changes = (Object.keys(original) as (keyof typeof original)[]).filter(
                                        key => !isDeepStrictEqual(original[key], next[key]));
                                    t.diagnostic(JSON.stringify({ afterHandover: wire, scenario, changes, sends: received.length - pre }));
                                    assert.deepEqual(changes, []);
                                    continue;
                                }
                                if (append) {
                                    const stale = await post();
                                    assert.equal(JSON.parse(await stale.text()).error.code, "STALE_REVISION");
                                    assert.equal(received.length, pre);
                                }
                                const fresh = await post(append ? encode([...messages, { role: "assistant", content: reply },
                                    { role: "user", content: "FRESH_FOLLOWUP" }]) : body);
                                const answer = await fresh.text();
                                assert.equal(fresh.status, 200, answer.slice(0, 100));
                                assert.equal(received.length, pre + 1);
                                const sent = received[pre];
                                assert.doesNotMatch(sent, /PRIVATE_/);
                                assert.ok((count(sent)?.upper ?? Infinity) + 1024 <= 262144);
                                if (append) assert.equal(sent.split(reply).length, 2);
                                if (blockOnly) {
                                    assert.equal(sent.split("WINNING_SUMMARY").length, 2);
                                    assert.equal(store.egressBlockView(live.id).get(blockId)?.full, snapshot.full);
                                }
                                assert.equal(store.egressUsageRows(live.id).filter(r => r.rowType === "F").length, 0);
                                if (scenario === "warm") {
                                    const next = await post(encode([...messages, { role: "assistant", content: "ok" },
                                        { role: "user", content: "AFTER_FIRST_COMMIT" }]));
                                    const response = await next.text();
                                    assert.equal(next.status, 200, response.slice(0, 100));
                                    assert.equal(received.length, pre + 2);
                                    assert.match(received[pre + 1], /AFTER_FIRST_COMMIT/);
                                }
                                assert.ok(isDeepStrictEqual(structuredClone(resident()), saved));
                                t.diagnostic(JSON.stringify({ handover: wire, scenario, sends: received.length - pre }));
                                continue;
                            }
                            _resetSessionsForTest();
                            _resetStoreForTest();
                            const cold = getStore().egressOpLogStore();
                            assert.ok(cold);
                            assert.equal(cold.egressStateMaxSeq(live.id), winner);
                            const restored = cold.egressStateView(live.id);
                            assert.equal(restored.length, second.length);
                            assert.ok(restored.every((r, i) => r.rid === second[i].rid && r.bytes === second[i].bytes));
                            if (append) {
                                const ref = "m" + String(messages.length + 1).padStart(5, "0");
                                for (const payload of retain ? [body] : [
                                    body,
                                    encode([...messages, {role: "user", content: "OLD_FOLLOWUP"}]),
                                    encode([...messages, {role: "assistant", content: "OTHER_BRANCH"}, {role: "user", content: "OLD_FOLLOWUP"}]),
                                ]) {
                                    const stale = await post(payload);
                                    const staleBody = await stale.text();
                                    t.diagnostic(JSON.stringify({ behind: wire, status: stale.status, winner, seq: cold.egressStateMaxSeq(live.id),
                                        restored: listSessions().find(s => s.id === live.id)?.coldLoadedAt !== undefined,
                                        sends: received.length - pre, current: cold.liveServerMessage(live.id, ref, replyId)?.text === reply }));
                                    assert.equal(received.length, pre);
                                    const error = JSON.parse(staleBody).error;
                                    assert.equal(error.code, "STALE_REVISION");
                                    assert.equal(error.retryable, false);
                                    assert.doesNotMatch(staleBody, /NEWER_ASSISTANT_REPLY|SOURCE_|bc2-append/);
                                    assert.equal(cold.egressStateMaxSeq(live.id), winner);
                                    assert.equal(cold.liveServerMessage(live.id, ref, replyId)?.text, reply);
                                }
                                const followup = encode([...messages, {role: "assistant", content: reply},
                                    {role: "user", content: "FRESH_FOLLOWUP"}]);
                                // The resident object still has the snapshot from the first refusal.
                                // A block-only writer wins before a perfectly valid follow-up.
                                cold.egressBlockAppendOps(live.id, [{ type: "I", blockId, snapshot }], "{}", Date.now());
                                const blockSeq = cold.egressBlockMaxSeq(live.id);
                                const moved = await post(followup);
                                const rejection = await moved.text();
                                t.diagnostic(JSON.stringify({ snapshot: wire, status: moved.status, sends: received.length - pre,
                                    retained: cold.egressBlockView(live.id).has(blockId) }));
                                assert.equal(moved.status, 500);
                                assert.equal(JSON.parse(rejection).error.code, "STALE_REVISION");
                                assert.doesNotMatch(rejection, /PRIVATE_BLOCK|NEWER_ASSISTANT_REPLY|SOURCE_|bc2-append/);
                                assert.equal(received.length, pre);
                                assert.equal(cold.egressStateMaxSeq(live.id), winner);
                                assert.equal(cold.egressBlockMaxSeq(live.id), blockSeq);
                                assert.equal(cold.egressBlockView(live.id).get(blockId)?.full, snapshot.full);
                                assert.equal(cold.egressUsageRows(live.id).length, 0);
                                if (!retain) {
                                    cold.egressBlockAppendOps(live.id, [{ type: "D", blockId, snapshot: { ...snapshot, reaped: true } }], "{}", Date.now());
                                }
                                _resetSessionsForTest();
                                const updated = await post(followup);
                                const answer = await updated.text();
                                assert.equal(updated.status, 200, answer.slice(0,120));
                                assert.equal(received.length, pre + 1);
                                assert.equal(received[pre].split(reply).length, 2);
                                assert.ok(received[pre].includes("FRESH_FOLLOWUP"));
                                assert.ok(cold.liveServerMessage(live.id, ref, replyId)?.text.endsWith(reply));
                                assert.equal(cold.egressBlockView(live.id).size, retain ? 1 : 0);
                                if (retain) {
                                    const kept = cold.egressBlockView(live.id).get(blockId);
                                    assert.ok(kept?.active && !kept.reaped);
                                    assert.equal(kept.full, snapshot.full);
                                    assert.equal(kept.one, snapshot.one);
                                    assert.deepEqual(kept.block?.effectiveMessageIds, covered);
                                    assert.deepEqual([kept.startSeq, kept.endSeq], [1, 2]);
                                    assert.deepEqual([kept.startMsgid, kept.endMsgid], covered);
                                    assert.ok(!received[pre].includes("PRIVATE_BLOCK"));
                                    assert.equal(received[pre].split("WINNING_SUMMARY").length, 2);
                                    assert.ok((count(received[pre])?.upper ?? Infinity) + 1024 <= 262144);
                                    const archived = cold.egressStateViewAt(live.id, winner);
                                    assert.equal(archived.length, restored.length);
                                    assert.ok(archived.every((row, i) => row.rid === restored[i].rid && row.bytes === restored[i].bytes));
                                    t.diagnostic(JSON.stringify({ retained: wire, sends: received.length - pre, status: updated.status,
                                        rows: archived.length, summary: true }));
                                }
                                assert.equal(cold.egressUsageRows(live.id).filter(r => r.rowType === "F").length, 0);
                                continue;
                            }
                            const recovered = await post();
                            const detail = await recovered.text();
                            assert.equal(recovered.status, 200, detail.slice(0,120));
                            assert.equal(received.length, pre + 1);
                            const ids = [...cold.egressBlockView(live.id).keys()];
                            const usage = cold.egressUsageRows(live.id).filter(r => r.rowType === "F");
                            // Cold prepare fits by marking long text with a reference.
                            // It must not resurrect the failed fold or its billing.
                            assert.deepEqual(ids, []);
                            assert.equal(usage.length, 0);
                            const sent = received[pre];
                            assert.ok(sent.includes("LAST_UNTOUCHED") && sent.includes("truncated for context space"));
                            assert.ok((count(sent)?.upper ?? Infinity) + 1024 <= 262144);
                            const loaded = listSessions().find(s => s.id === live.id);
                            assert.ok(loaded && loaded !== live);
                            for (const [i, message] of messages.entries()) {
                                const ref = "m" + String(i + 1).padStart(5, "0");
                                const raw = loaded.state.messageRefs.byRef[ref];
                                assert.ok(raw && (sent.includes(message.content) || sent.includes(ref)), ref);
                                const got = cold.liveServerMessage(live.id, ref, raw);
                                const original = JSON.parse(second.find(r => r.rid === i + 1)!.bytes);
                                assert.ok(got && got.role === message.role && got.text === original.text, ref);
                                assert.ok(got.text.endsWith(message.content), ref);
                            }
                            const error = JSON.parse(reason).error;
                            assert.equal(error.code, "STALE_REVISION");
                            assert.equal(error.retryable, false);
                            t.diagnostic(JSON.stringify({
                                conflict: wire, winner, recovered: recovered.status, originals: messages.length,
                                sends: received.length - pre, blocks: ids.length, events: usage.length, code: error.code,
                            }));
                            continue;
                        }
                        const held = listSessions().find(s => s.id.includes(failedId));
                        assert.ok(held && pendingFoldUsage(held));
                        assert.equal(held.inFlight, 0);
                        assert.throws(() => getSession("other-" + wire), /session pool exhausted/);
                        assert.ok(getSession(held.id) === held);
                        const pending = pendingFoldUsage(held);
                        const coveredIds = held.state.blocks.at(-1)!.effectiveMessageIds;
                        const coveredRow = store.egressStateView(held.id).find(row =>
                            row.rid && coveredIds.includes(JSON.parse(row.bytes).id));
                        assert.ok(coveredRow?.rid);
                        const edited = messages.map((m, i) => i + 1 === coveredRow.rid ? { ...m, content: m.content.slice(0, -1) + "x" } : m);
                        assert.ok(encode(edited) !== body && encode(edited).length === body.length);
                        for (const [kind, payload, ids] of [
                            ["source", encode(edited), undefined],
                            ["tail", body.replace("LAST_UNTOUCHED", "PRIVATE_TAIL"), undefined],
                            ["identity", body, messages.map((_, i) => "other-id-" + i).join(",")],
                            ["destination", body, undefined],
                        ] as const) {
                            const changed = await post(payload, ids,
                                kind === "destination" ? address.replace(endpoint, origin + "/alternate" + path) : address);
                            const rejected = await changed.text();
                            t.diagnostic(JSON.stringify({ changedFold: wire, kind, status: changed.status, sends: received.length - pre,
                                held: pendingFoldUsage(held) === pending, seq: store.egressStateMaxSeq(held.id), sourceSeq }));
                            assert.equal(received.length, pre);
                            assert.equal(changed.status, 500);
                            assert.equal(JSON.parse(rejected).error.code, "STALE_REVISION");
                            assert.equal(JSON.parse(rejected).error.retryable, false);
                            assert.doesNotMatch(rejected, /PRIVATE_|SOURCE_|bc2-retry|other-id-/);
                            assert.ok(pendingFoldUsage(held) === pending);
                            assert.equal(store.egressStateMaxSeq(held.id), sourceSeq);
                            assert.equal(store.egressBlockView(held.id).size, 0);
                            assert.equal(store.egressUsageRows(held.id).length, 0);
                        }
                        const retried = await post();
                        const result = await retried.text();
                        assert.equal(retried.status,200,result.slice(0,120));
                        assert.equal(received.length,pre+1);
                        const target = listSessions().find(s => s.id.includes(failedId));
                        assert.ok(target);
                        const bids = [...store.egressBlockView(target.id).keys()];
                        const logged = store.egressUsageRows(target.id).filter(r=>r.rowType==="F").map(r=>JSON.parse(r.payloadText).bid);
                        assert.equal(bids.length,1);
                        assert.deepEqual(logged,bids);
                        assert.ok(target === held && !pendingFoldUsage(held));
                        assert.equal(target.inFlight, 0);
                        getSession("other-" + wire);
                        assert.ok(!listSessions().includes(held));
                        _resetSessionsForTest(limits.maxSessions, limits.budgetBytes);
                        t.diagnostic(JSON.stringify({ retriedBatch: wire, status: retried.status, sends: received.length-pre, blocks: bids.length, events: logged.length }));
                    }
                    samples.length = 0;
                    activeId = sessionId;
                    sourceSeq = undefined;
                    const before = received.length;
                    readings.length = 0;
                    const response = await fetch(address, {
                        method: "POST",
                        headers: { "content-type": "application/json", "x-acp-session": sessionId },
                        body,
                        signal: AbortSignal.timeout(8000),
                    });
                    const detail = await response.text();
                    const session = listSessions().find((s) => s.id.includes(sessionId));
                    assert.ok(session);
                    t.diagnostic(
                        JSON.stringify({
                            size,
                            wire,
                            readings,
                            exact: samples.map((v, i) => samples.indexOf(v)),
                            folds: session.state.blocks.length,
                            status: response.status,
                            sends: received.length - before,
                        }),
                    );
                    assert.equal(readings[0] + 1024 > 262144, size >= 22000);
                    assert.ok(sourceSeq);
                    const rows = getStore().egressOpLogStore()?.egressStateViewAt(session.id, sourceSeq);
                    assert.ok(rows);
                    for (const [i, m] of messages.entries()) {
                        const original = rows.find((row) => row.rid === i + 1);
                        assert.ok(original?.bytes.includes(m.content), "lost source " + i);
                    }
                    if (size === 24000 || size === 23000) {
                        assert.equal(response.status, 413);
                        assert.equal(JSON.parse(detail).error.code, "BUDGET_EXCEEDED");
                        assert.equal(received.length, before);
                        assert.equal(session.state.blocks.length, 0);
                        assert.equal(readings.length, 2);
                        if (size === 24000) assert.ok(readings.every((n) => n === 310400));
                        else assert.equal(readings[1], Infinity);
                        continue;
                    }
                    assert.equal(response.status, 200, detail.slice(0, 120));
                    assert.equal(received.length, before + 1);
                    assert.equal(session.state.blocks.length > 0, size >= 22000);
                    if (size === 22000) assert.equal(session.state.blocks.length, 1);
                    if (size === 28000) {
                        assert.equal(session.state.blocks.length, 2);
                        assert.ok(readings[0] > readings[1] && readings[1] + 1024 > 262144);
                        assert.ok(readings.at(-1)! < readings[1] && readings.at(-1)! + 1024 <= 262144);
                    }
                    // Actual reprepare must preserve the complete preview on these plain text fixtures.
                    assert.equal(samples.length, size === 6000 ? 2 : size === 22000 ? 4 : 5);
                    if (size >= 22000) assert.ok(samples[1] === samples[2], "first projected body drifted");
                    if (size === 28000) assert.ok(samples[3] === samples[4], "second projected body drifted");
                    const actual = received[before];
                    assert.ok(samples.at(-1) === actual);
                    assert.ok(actual.includes("LAST_UNTOUCHED"));
                    assert.ok((count(actual)?.upper ?? Infinity) + 1024 <= 262144);
                    if (size === 28000) {
                        assert.notEqual(session.metadata.egressAuthority, true);
                        const ids = session.state.blocks.map(b => b.blockId);
                        assert.equal((await getStore().flushSessionNow(session)).ok, true);
                        _resetSessionsForTest();
                        _resetStoreForTest();
                        const reopened = getStore().egressOpLogStore();
                        assert.ok(reopened);
                        assert.equal(reopened.hasLegacyTables(), false);
                        const cold = await getStore().loadReadOnlyAsync(session.id, session.meta);
                        assert.ok(cold);
                        assert.deepEqual(cold.state.blocks.map(b => b.blockId), ids);
                        for (const id of ids) {
                            const contents = cold.blockContents.get(id);
                            assert.ok(contents && contents.full.text.length > 0);
                            assert.ok(contents.full.text === session.blockContents.get(id)?.full.text);
                        }
                        const restored = reopened.egressStateViewAt(session.id, sourceSeq);
                        assert.deepEqual(restored.map(r => r.rid), rows.map(r => r.rid));
                        for (const [i, row] of restored.entries())
                            assert.ok(row.bytes === rows[i].bytes, "changed archived bytes at " + i);
                        const live = reopened.egressStateView(session.id).filter(r => r.rid);
                        assert.ok(live.length > 0);
                        for (const row of live) {
                            const ref = "m" + String(row.rid).padStart(5, "0");
                            const id = row.msgid || JSON.parse(row.bytes).id;
                            assert.ok(id);
                            assert.equal(cold.state.messageRefs.byRef[ref], id);
                            assert.equal(cold.state.messageRefs.byRaw[id], ref);
                        }
                        t.diagnostic(JSON.stringify({ reopened: wire, blocks: ids.length, rows: restored.length, live: live.length }));
                    }
                }
            });
    },
);

for (const status of [400, 413, 502, 503]) {
    test(`BC2 HTTP client retry cannot resend identical bytes after a confirmed provider overflow (${status})`, async (t) => {
        _resetSessionsForTest();
        _resetStoreForTest();
        registry({});
        const seen: string[] = [];
        const rejection = JSON.stringify({ error: { code: "context_length_exceeded", message: "prompt is too long" } });
        const provider = createServer(async (req, res) => {
            let wire = "";
            for await (const chunk of req) wire += chunk;
            seen.push(wire);
            res.writeHead(status, { "content-type": "application/json" });
            res.end(rejection);
        });
        provider.listen(0, "127.0.0.1");
        await once(provider, "listening");
        t.after(() => {
            provider.close();
            provider.closeAllConnections();
        });
        const origin = "http://127.0.0.1:" + (provider.address() as AddressInfo).port;
        const endpoint = origin + "/v1/chat/completions";
        const measured: string[] = [];
        const app = createContextOrchestrator([{
            endpoint, wire: "openai", model: "bc2-test", revision: "replay", window: 262144,
            maxOutput: 32768, maxInput: 262144, margin: 0,
            count: (wire) => {
                measured.push(wire);
                return { upper: Buffer.byteLength(wire) };
            },
        }]);
        const proxy = await app.listen(options(origin));
        await once(proxy, "listening");
        t.after(() => {
            proxy.close();
            proxy.closeAllConnections();
            _resetStoreForTest();
        });
        const address = "http://127.0.0.1:" + (proxy.address() as AddressInfo).port + "/bili/" + endpoint;
        const send = () => fetch(address, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "bc2-rejected-repeat-" + status },
            body: JSON.stringify({
                model: "bc2-test", stream: false, max_tokens: 1024,
                messages: [{ role: "user", content: "REPEAT_ONLY_THIS_PROMPT" }],
            }),
            signal: AbortSignal.timeout(10000),
        });
        const first = await send();
        assert.equal(first.status, status);
        assert.equal(await first.text(), rejection);
        assert.equal(seen.length, 1);
        measured.length = 0;
        const second = await send();
        const result = await second.text();
        t.diagnostic(JSON.stringify({ initial: first.status, repeated: second.status, exact: measured.includes(seen[0]), sends: seen.length }));
        assert.equal(second.status, 413);
        assert.equal(JSON.parse(result).error.code, "PROVIDER_LIMIT");
        assert.equal(second.headers.get("x-bili-retryable"), "false");
        assert.doesNotMatch(result, /REPEAT_ONLY_THIS_PROMPT|prompt is too long/);
        assert.ok(measured.includes(seen[0]));
        assert.equal(seen.length, 1);
    });
}

test("BC2 HTTP proxy denies an unapproved remote deployment before dialing it", async (t) => {
    _resetStoreForTest();
    registry({});
    const origin = "https://provider.invalid";
    const endpoint = origin + "/v1/chat/completions";
    let measured = 0;
    const app = createContextOrchestrator([{
        endpoint, model: "bc2-test", revision: "v1", wire: "openai",
        window: 262144, maxInput: 262144, maxOutput: 32768, margin: 0,
        count: () => { measured++; return { upper: 50 }; },
    }]);
    const proxy = await app.listen(options(origin));
    await once(proxy, "listening");
    t.after(() => {
        proxy.close();
        proxy.closeAllConnections();
        _resetStoreForTest();
    });
    const address = "http://127.0.0.1:" + (proxy.address() as AddressInfo).port + "/v1/chat/completions";
    const res = await fetch(address, {
        method: "POST",
        headers: { "content-type": "application/json", "x-acp-session": "bc2-denied" },
        body: JSON.stringify({
            model: "bc2-test", stream: false, max_tokens: 1024,
            messages: [{ role: "user", content: "PRIVATE_PROMPT" }],
        }),
        signal: AbortSignal.timeout(10000),
    });
    const body = await res.text();
    assert.ok(measured > 0, String(res.status));
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("x-bili-retryable"), "false");
    assert.deepEqual(JSON.parse(body).error, {
        code: "SCOPE_DENIED", type: "permission_error", message: "SCOPE_DENIED", retryable: false,
    });
    assert.doesNotMatch(body, /PRIVATE_PROMPT|provider[.]invalid/);
});

test("BC2 tunnel checks consent before DNS and retains upstream destination checks", async t => {
    _resetStoreForTest();
    registry({});
    const origin = "https://provider.invalid";
    const endpoint = origin + "/v1/chat/completions";
    let grant: string | null = null;
    const queries: string[] = [];
    const mock = t.mock.method(dns, "lookup", async (host: string) => {
        queries.push(host);
        return [{address: "169.254.1.1", family: 4}];
    });
    syncBuiltinESMExports();
    t.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
    });
    const app = createContextOrchestrator([{
        endpoint, model: "bc2-test", revision: "v1", wire: "openai",
        window: 262144, maxInput: 262144, maxOutput: 32768, margin: 0,
        count: () => ({ upper: 50 }),
        remoteConsent: {version: "v1", currentVersion: () => grant},
    }]);
    const proxy = await app.listen(options(origin));
    await once(proxy, "listening");
    t.after(() => {
        proxy.close();
        proxy.closeAllConnections();
        _resetStoreForTest();
    });
    const base = "http://127.0.0.1:" + (proxy.address() as AddressInfo).port + "/bili/";
    async function request(target: string) {
        const res = await fetch(base + target, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "bc2-test", messages: [{ role: "user", content: "PRIVATE_TEXT" }] }),
            signal: AbortSignal.timeout(10000),
        });
        assert.equal(res.status, 403);
        return await res.json() as {error: {code?:string}; code?:string; detail?: string};
    }
    const first = await request(endpoint);
    assert.deepEqual(queries, []);
    assert.equal(first.error.code, "SCOPE_DENIED");
    grant = "v1";
    assert.equal((await request(endpoint + "/unregistered")).error.code, "SCOPE_DENIED");
    assert.equal((await request(endpoint.replace("provider","different"))).error.code, "SCOPE_DENIED");
    assert.deepEqual(queries, []);
    const blocked = await request(endpoint);
    assert.equal(blocked.code, "tunnel_destination_denied");
    assert.equal(blocked.detail, "linkLocal");
    grant = null;
    assert.equal((await request(endpoint)).error.code, "SCOPE_DENIED");
    assert.deepEqual(queries, ["provider.invalid"]);
});

test("M13 decoded text and normalized cost on four live SSE lanes", { timeout: 30000 }, async (t) => {
    _resetStoreForTest();
    registry({});
    const lanes = [
        ["openai", "/v1/chat/completions"],
        ["responses", "/v1/responses"],
        ["anthropic", "/v1/messages"],
        ["google", "/v1beta/models/bc2-test:streamGenerateContent?alt=sse"],
    ] as const;
    let visible = false;
    let retryBodies: string[] | undefined;
    let retryOutcome = "complete";
    const provider = createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        retryBodies?.push(body);
        if (retryBodies?.length === 2 && retryOutcome === "rejected") {
            res.writeHead(422, { "content-type": "application/json" });
            res.end('{"error":{"message":"invalid"}}');
            return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        function emit(data: Record<string, unknown>) {
            if (data.type) res.write("event: " + data.type + "\n");
            res.write("data: " + JSON.stringify(data) + "\n\n");
        }
        const second = retryBodies?.length === 2;
        const text = retryBodies?.length === 1 ? "" : visible ? "confirmed" : "";
        switch (lanes.find(([, p]) => p === req.url)?.[0]) {
            case "openai":
                emit({ choices: [{ index: 0, delta: { reasoning_content: "think" } }] });
                if (!visible)
                    emit({
                        choices: [
                            {
                                index: 0,
                                delta: {
                                    tool_calls: [
                                        {
                                            index: 0,
                                            id: "call_1",
                                            type: "function",
                                            function: { name: "noop", arguments: "{}" },
                                        },
                                    ],
                                },
                            },
                        ],
                    });
                emit({
                    choices: [{ index: 0, delta: { content: text }, finish_reason: visible ? "stop" : "tool_calls" }],
                    usage: second && retryOutcome === "partial" ? { completion_tokens: 7 } : {
                        prompt_tokens: second ? 9100 : 8000,
                        prompt_tokens_details: { cached_tokens: second ? 7100 : 5000 },
                        completion_tokens: second ? 7 : 2,
                    },
                });
                res.write("data: [DONE]\n\n");
                break;
            case "responses":
                emit({ type: "response.reasoning_summary_text.delta", delta: "think" });
                emit({ type: "response.output_text.delta", output_index: 0, item_id: "msg_1", delta: text });
                const tool = { type: "function_call", name: "noop", call_id: "call_1", id: "fc_1", arguments: "{}" };
                if (!visible) {
                    emit({ type: "response.output_item.added", output_index: 1, item: tool });
                    emit({ type: "response.output_item.done", output_index: 1, item: tool });
                }
                emit({
                    type: "response.completed",
                    response: {
                        id: "resp_1",
                        status: "completed",
                        output: visible ? [] : [tool],
                        usage: second
                            ? { input_tokens: 9100, input_tokens_details: { cached_tokens: 7100 }, output_tokens: 7 }
                            : { input_tokens: 8000, input_tokens_details: { cached_tokens: 5000 }, output_tokens: 2 },
                    },
                });
                break;
            case "anthropic":
                emit({
                    type: "message_start",
                    message: {
                        id: "msg_1",
                        type: "message",
                        role: "assistant",
                        model: "bc2-test",
                        content: [],
                        usage: { input_tokens: 3000, cache_read_input_tokens: 4500, cache_creation_input_tokens: 500 },
                    },
                });
                emit({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
                emit({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
                emit({ type: "content_block_stop", index: 0 });
                emit({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } });
                emit({ type: "message_stop" });
                break;
            case "google":
                emit({
                    candidates: [
                        {
                            index: 0,
                            content: {
                                role: "model",
                                parts: [
                                    { thought: true, text: "think" },
                                    { text },
                                    ...(visible ? [] : [{ functionCall: { name: "noop", args: {} } }]),
                                ],
                            },
                            finishReason: "STOP",
                        },
                    ],
                    usageMetadata: { promptTokenCount: 8000, cachedContentTokenCount: 5000, candidatesTokenCount: 2 },
                });
                break;
            default:
                assert.fail("unexpected route");
        }
        res.end();
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    t.after(() => {
        provider.close();
        provider.closeAllConnections();
        _resetStoreForTest();
    });
    const origin = "http://127.0.0.1:" + (provider.address() as AddressInfo).port;
    const scope = {};
    const app = createContextOrchestrator(
        lanes.map(([wire, path]) => ({
            endpoint: origin + path,
            wire,
            model: "bc2-test",
            revision: "test",
            window: 262144,
            maxOutput: 32768,
            maxInput: 262144,
            margin: 32,
            count: () => ({ upper: 5000 }),
            pricesUsdPerMillion: { version: "probe", input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 4 },
        })),
        { providerCacheMetrics: { currentScope: () => scope } },
    );
    const proxy = await app.listen(options(origin));
    await once(proxy, "listening");
    t.after(() => {
        proxy.close();
        proxy.closeAllConnections();
    });
    const host = "http://127.0.0.1:" + (proxy.address() as AddressInfo).port;
    for (const plugin of [false, true])
        for (const show of [false, true])
            for (const [wire, path] of lanes)
                await t.test(wire + " plugin=" + plugin + " text=" + show, async () => {
                    visible = show;
                    const before = app.providerCacheStats!;
                    const input = [{ role: "user", content: "hello world" }];
                    const body =
                        wire === "google"
                            ? {
                                  contents: [{ role: "user", parts: [{ text: "hello world" }] }],
                                  generationConfig: { maxOutputTokens: 512 },
                              }
                            : {
                                  model: "bc2-test",
                                  stream: true,
                                  ...(wire === "responses"
                                      ? { input, max_output_tokens: 512 }
                                      : { messages: input, max_tokens: 512 }),
                              };
                    const response = await (plugin ? postPluginFixture : fetch)(host + "/bili/" + origin + path, {
                        method: "POST",
                        headers: {
                            "content-type": "application/json",
                            "x-acp-session": "stream-" + [wire, plugin, show].join("-"),
                            ...(plugin ? { "x-bili-plugin": "test-agent" } : {}),
                        },
                        body: JSON.stringify(body),
                        signal: AbortSignal.timeout(5000),
                    });
                    const result = await response.text();
                    assert.equal(response.status, 200, result.slice(0, 200));
                    if (show) assert.match(result, /confirmed/);
                    const metrics = app.providerCacheStats!;
                    assert.equal(metrics.receipts, before.receipts + 1);
                    assert.equal(metrics.firstTextSamples, before.firstTextSamples + Number(show));
                    assert.equal(metrics.inputTokens, before.inputTokens + 8000);
                    assert.equal(app.providerCostUsd?.receipts, metrics.receipts);
                });
    t.diagnostic(JSON.stringify({ sse: app.providerCacheStats, cost: app.providerCostUsd }));
    assert.deepEqual(app.providerCostUsd, {
        version: "probe",
        receipts: 16,
        inputTokens: 128000,
        outputTokens: 32,
        input: "0.048",
        cacheRead: "0.0078",
        cacheWrite: "0.0025",
        output: "0.000128",
        total: "0.058428",
    });
    for (const plugin of [false, true]) for (const outcome of ["complete", "responses", "partial", "rejected"]) {
        await t.test("continuation " + outcome + " plugin=" + plugin, async () => {
            const responses = outcome === "responses";
            const both = responses || outcome === "complete";
            const id = "stream-retry-" + plugin + "-" + outcome;
            const input = [{ role: "user", content: "hello world" }];
            retryOutcome = outcome;
            const before = app.providerCacheStats!;
            const cost = app.providerCostUsd!;
            retryBodies = [];
            const r = await (plugin ? postPluginFixture : fetch)(host + "/bili/" + origin + lanes[responses ? 1 : 0][1], {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-acp-session": id,
                    ...(plugin ? { "x-bili-plugin": "test-agent" } : {}),
                },
                body: JSON.stringify({
                    model: "bc2-test",
                    stream: true,
                    ...(responses ? { input, max_output_tokens: 512 } : { messages: input, max_tokens: 512 }),
                }),
                signal: AbortSignal.timeout(5000),
            });
            const result = await r.text();
            assert.equal(r.status, 200);
            assert.equal(retryBodies.length, 2);
            assert.notEqual(retryBodies[1], retryBodies[0]);
            assert.equal(result.includes("confirmed"), outcome !== "rejected");
            const after = app.providerCacheStats!;
            assert.equal(after.attempts, before.attempts + 2);
            assert.equal(after.receipts - before.receipts, both ? 2 : 1);
            assert.equal(after.firstTextSamples - before.firstTextSamples, Number(both));
            assert.equal(after.inputTokens - before.inputTokens, both ? 17100 : 8000);
            assert.equal(after.readTokens - before.readTokens, both ? 12100 : 5000);
            const billed = app.providerCostUsd!;
            assert.equal(billed.receipts - cost.receipts, both ? 2 : 1);
            assert.equal(billed.inputTokens - cost.inputTokens, both ? 17100 : 8000);
            assert.equal(billed.outputTokens - cost.outputTokens, both ? 9 : 2);
            assert.equal((Number(billed.total) - Number(cost.total)).toFixed(6), both ? "0.006246" : "0.003508");
            if (both) {
                const stats = listSessions().find((s) => s.id.includes(id))!.stats;
                assert.equal(stats.inputTokens, plugin ? 9100 : 17100);
                assert.equal(stats.outputTokens, plugin ? 7 : 9);
            }
        });
    }
});
