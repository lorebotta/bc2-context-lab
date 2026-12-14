import test from "node:test";
import assert from "node:assert/strict";
import { createCore, type Config } from "acp-kernel";
import { withFetchTransport } from "../src/fetch-transport.ts";
import { _liveUpstreamTimersForTest } from "../src/fetch-util.ts";
import { compressLoopResponsesJson } from "../src/compress-loop-responses.ts";
import { getSession, queueSessionLock, withSessionLock } from "../src/session.ts";
import { setImmediate as nextTurn } from "node:timers/promises";

const reply = () => Response.json({ id: "final", status: "completed", output: [] });
function turn(phase: string) {
    const controller = new AbortController();
    const log: string[] = [];
    const ctx = {
        core: createCore(), config: { modelContextLimit: 200000 } as Config, messages: [],
        session: getSession("cancel-json-" + phase), signal: controller.signal, textProtocol: true,
        log: (msg: string) => log.push(msg),
    };
    const call = {
        type: "function_call", id: "fc_replay", call_id: "call_replay", name: "compress",
        arguments: JSON.stringify({ content: [] }),
    };
    const initial = { id: "first", status: "completed", output: [call] };
    const body = { model: "synthetic", input: [{ type: "message", role: "user", content: "start" }] };
    const opts = { url: "http://127.0.0.1:9/v1/responses", headers: { "content-type": "application/json" } };
    return { controller, ctx, log, initial, body, opts };
}

for (const stage of ["before", "transform", "egress", "resign", "transport"]) {
    test("Responses JSON propagates cancellation at " + stage + " and releases upstream timers", async () => {
        const { controller, ctx, initial, body, opts, log } = turn(stage);
        let sent = 0, signed = 0, observedAbort = false;
        const before = _liveUpstreamTimersForTest();
        if (stage === "before") controller.abort();
        const run = () => compressLoopResponsesJson(initial, ctx, body, {
            ...opts,
            wireTransform(value) {
                if (stage === "transform") controller.abort();
                return value;
            },
            async egress(value) {
                await Promise.resolve();
                if (stage === "egress") controller.abort();
                return value;
            },
            resign() {
                signed++;
                if (stage === "resign") controller.abort();
            },
        });
        await withFetchTransport(async (_url, init) => {
            sent++;
            if (stage === "transport") {
                controller.abort();
                observedAbort = init.signal?.aborted === true;
                init.signal?.throwIfAborted();
            }
            return reply();
        }, () => assert.rejects(run, { name: "AbortError" }));
        assert.equal(sent, Number(stage === "transport"));
        assert.equal(signed, Number(stage === "resign" || stage === "transport"));
        assert.equal(observedAbort, stage === "transport");
        assert.equal(_liveUpstreamTimersForTest(), before);
        if (stage === "before") assert.deepEqual(log, []);
    });
}

test("a completed JSON replay still signs and transmits the exact transformed body once", async () => {
    const { ctx, initial, body, opts } = turn("success");
    const calls: string[] = [];
    const answer = await withFetchTransport(async (_url, init) => {
        calls.push(String(init.body));
        assert.equal(init.signal?.aborted, false);
        return reply();
    }, () => compressLoopResponsesJson(initial, ctx, body, {
        ...opts, egress: async () => '{"model":"fixture"}',
        resign: (_headers, value) => calls.push(String(value)),
    }));
    assert.equal(answer.id, "final");
    assert.deepEqual(calls, ['{"model":"fixture"}', '{"model":"fixture"}']);
});

for (const mixed of [true, false]) {
    test("cancel a queued JSON mutation before the previous owner releases, mixed=" + mixed, async () => {
        const { controller, ctx, initial, body, opts, log } = turn("lock-" + mixed);
        if (mixed) initial.output.push({ ...initial.output[0], name: "host", call_id: "call_host", id: "fc_host" });
        const owner = queueSessionLock(ctx.session);
        await owner.prev;
        const held = ctx.session.lockChain;
        let successor = false;
        const reason = new Error("cancelled in queue");
        const result = compressLoopResponsesJson(initial, ctx, body, opts).catch(error => error);
        try {
            await nextTurn();
            assert.notEqual(ctx.session.lockChain, held);
            const tail = withSessionLock(ctx.session, () => { successor = true; });
            controller.abort(reason);
            assert.equal(await Promise.race([result, nextTurn("still waiting")]), reason);
            assert.equal(successor, false);
            owner.release();
            await tail;
            assert.equal(successor, true);
            assert.deepEqual(log, []);
        } finally {
            owner.release();
            await result;
        }
    });
}

test("cancellation during the first read-only call stops a mixed round", async () => {
    const { controller, ctx, initial, body, opts, log } = turn("read");
    initial.output[0].name = "acp_status";
    initial.output.push({ ...initial.output[0], id: "fc_other", call_id: "call_other" },
        { ...initial.output[0], name: "host", id: "fc_host", call_id: "call_host" });
    ctx.log = message => {
        controller.abort();
        return log.push(message);
    };
    await assert.rejects(compressLoopResponsesJson(initial, ctx, body, opts), { name: "AbortError" });
    assert.equal(log.length, 1);
});

test("late JSON from a transport that ignores cancellation is discarded", async () => {
    const { controller, ctx, initial, body, opts } = turn("late");
    const before = _liveUpstreamTimersForTest();
    await withFetchTransport(async () => {
        return new Response(new ReadableStream({
            async pull(stream) {
                await nextTurn();
                controller.abort();
                stream.enqueue(new TextEncoder().encode('{"id":"late","output":[]}'));
                stream.close();
            },
        }));
    }, () => assert.rejects(compressLoopResponsesJson(initial, ctx, body, opts), { name: "AbortError" }));
    assert.equal(_liveUpstreamTimersForTest(), before);
});
