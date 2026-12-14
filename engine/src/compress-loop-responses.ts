import {
    type CompressionCore,
    type Config,
    type CoreMessage,
} from "acp-kernel";
import { lastCompressSuffix, queueSessionLock, withSessionLock, type Session } from "./session.js";
import { extractResponsesTextTriggers, PROXY_TOOL_NAMES, MUTATING_PROXY_TOOLS } from "./compress-tool.js";
import { log as loggerLog } from "./logger.js";
import { drainPendingRetrievals, imageRescaleToolArmed } from "./store.js";
import { imageRescaleMaxDim } from "./knobs.js";
import { applyImageRescaleItems } from "./image-rescale.js";
import { executeProxyToolAsync, buildVisibilityMarker } from "./loop/core.js";
import { hoistTrappedToolItems } from "./tool-pair-order.js";
import { mergeAdjacentConfigurationUpdates } from "./responses-tool-output.js";
import { type ResponseInputItem } from "acp-kernel/wire";
import { MAX_LOOP_ROUNDS } from "./loop/index.js";
import { stripResponsesText } from "./loop/tag-echo-filter.js";
import { fetchWithRetry, UpstreamHttpError } from "./fetch-util.js";
import { proxyDispatcher } from "./upstream-proxy.js";
import { proxyReceipt } from "./stream-responses.js";
import type { ProxyToolCtx } from "./decompress-shared.js";

interface CompressLoopResponsesCtx {
    signal?: AbortSignal;
    core: CompressionCore;
    config: Config;
    messages: CoreMessage[];
    session: Session;
    log: (msg: string) => void;
    /** Resolved upstream proxy URL (http://host:port) or undefined for direct. */
    proxyUrl?: string;
    textProtocol?: boolean;
    /** #862: when `false`, suppress 📦/❌ visibility markers (same contract as
     *  LoopCtx.visibilityMarkers). Default (undefined) keeps markers on. */
    visibilityMarkers?: boolean;
}

interface RequestOptions {
    url: string;
    headers: Record<string, string>;
    /** Final-stage wire transform (compat.roles, #552) — same contract as the
     *  unified loop's RequestOptions.wireTransform. */
    wireTransform?: (body: Record<string, unknown>) => Record<string, unknown>;
    /** #1884: re-sign hook for the armed tunnel — same contract as the unified
     *  loop's RequestOptions.resign (loop/core.ts): invoked with the outgoing
     *  headers and the final round body right before egress. */
    resign?: (headers: Record<string, string>, body: string | Buffer) => void;
    /** #6003 phase 2: user egress-transform pipeline hook — runs after the round
     *  body is built and before resign so the signature covers shipped bytes.
     *  undefined when unconfigured (exact no-op). */
    egress?: (body: string | Buffer) => Promise<string | Buffer>;
}

interface FunctionCallAccumulator {
    callId: string;
    name: string;
    arguments: string;
}

// Only log the failure category and size. Both malformed input and a
// SyntaxError message can include arbitrary fragments of conversation text.
function decodeCall(call: FunctionCallAccumulator): { args: Record<string, unknown>; rawArgs?: string } {
    try {
        return { args: JSON.parse(call.arguments) as Record<string, unknown> };
    } catch {
        loggerLog("warn", `[acp-compress-args] ${call.name} JSON.parse failed (len=${call.arguments.length})`);
        // #1502: preserve the original for the lenient compression parser.
        return { args: {}, rawArgs: call.arguments };
    }
}

// Parse each complete output part independently. A directive must never be
// constructed by joining two messages across a citation or a native call.
function responsesJsonOutput(response: Record<string, unknown>) {
    const proxyCalls: FunctionCallAccumulator[] = [];
    const visible: unknown[] = [];
    const replay: ResponseInputItem[] = [];
    let requiresRelay = false;
    for (const item of Array.isArray(response.output) ? response.output : []) {
        if (item?.type === "function_call" && PROXY_TOOL_NAMES.has(item.name)) {
            proxyCalls.push({
                callId: typeof item.call_id === "string" ? item.call_id : "",
                name: item.name,
                arguments: typeof item.arguments === "string" ? item.arguments : "",
            });
            // The one-shot JSON rewriter downstream must not execute it again.
            continue;
        }
        if (item?.type !== "message" || (item.role !== undefined && item.role !== "assistant") || !Array.isArray(item.content)) {
            visible.push(item);
            // Host actions (including custom calls), approvals and unknown
            // items must reach the client even when a proxy tool also runs.
            if (item?.type !== "reasoning") requiresRelay = true;
            continue;
        }
        const text: Array<{ type: "output_text"; text: string }> = [];
        const content = item.content.map((part: Record<string, unknown> | null) => {
            if (part?.type !== "output_text" || typeof part.text !== "string"
                || (part.annotations != null && (!Array.isArray(part.annotations) || part.annotations.length > 0))) {
                // Offsets and opaque content cannot safely be rebased.
                requiresRelay = true;
                return part;
            }
            const extracted = extractResponsesTextTriggers(part.text);
            for (const call of extracted.calls) proxyCalls.push(call);
            const clean = extracted.calls.length ? extracted.clean : part.text;
            if (clean.length) text.push({ type: "output_text", text: clean });
            return clean === part.text ? part : { ...part, text: clean };
        });
        visible.push({ ...item, content });
        if (text.some(part => part.text.trim())) replay.push({ type: "message", role: "assistant", content: text });
    }
    return { proxyCalls, visible, replay, requiresRelay };
}

// Cancel only our wait. The shared queue still orders later writers behind
// the previous owner, and an active mutation keeps its lock until it settles.
async function runLocked<T>(ctx: CompressLoopResponsesCtx, execute: () => Promise<T>): Promise<T> {
    if (!ctx.signal) return withSessionLock(ctx.session, execute);
    const slot = queueSessionLock(ctx.session);
    try {
        await slot.wait(ctx.signal);
        ctx.signal.throwIfAborted();
        return await execute();
    } finally {
        slot.release();
    }
}

// #1459: executes + surfaces EVERY proxy call in a round that does not
// re-request — read-only AND mutating. Mirrors the streaming loop
// (loop/core.ts), which executes proxy tools before its `realCalls === 0`
// re-request gate: a mixed round (e.g. compress text trigger + real tool
// call) executes the compress, surfaces the marker, and relays the response
// instead of silently dropping the trigger. Mutating calls run under
// withSessionLock, same as the re-request branch below and the streaming loop.
async function surfaceProxyJson(
    current: Record<string, unknown>,
    proxyCalls: FunctionCallAccumulator[],
    ctx: CompressLoopResponsesCtx,
): Promise<Record<string, unknown>> {
    const markers: string[] = [];
    const ranges: string[] = [];
    const terminal: CompressLoopResponsesCtx & ProxyToolCtx = {
        ...ctx, inlineRange: text => ranges.push(JSON.stringify({ type: "untrusted_range", text })),
    };
    for (const call of proxyCalls) {
        ctx.signal?.throwIfAborted();
        const mutating = MUTATING_PROXY_TOOLS.has(call.name);
        const { args, rawArgs } = decodeCall(call);
        let result: string;
        try {
            const execute = () => {
                ctx.signal?.throwIfAborted();
                return executeProxyToolAsync(call.name, args, terminal, call.callId, rawArgs, ctx.signal);
            };
            const toolResult = mutating ? await runLocked(ctx, execute) : await execute();
            ctx.signal?.throwIfAborted();
            result = toolResult.text;
            ctx.log(`[acp-proxy: responses JSON ${call.name}${mutating ? "" : " (read-only)"} completed (len=${result.length})]`);
        } catch {
            ctx.signal?.throwIfAborted();
            result = `\u274c [ACP] ${call.name} FAILED`;
            ctx.log(`[acp-proxy: responses JSON ${call.name}${mutating ? "" : " (read-only)"} FAILED]`);
        }
        if (ctx.visibilityMarkers !== false) markers.push(buildVisibilityMarker(call.name, result));
    }
    ctx.signal?.throwIfAborted();
    if (!markers.length && !ranges.length) return current;
    const out = Array.isArray(current.output) ? [...(current.output as unknown[])] : [];
    const markerItem = proxyReceipt(markers.length ? [markers.join("\n"), ...ranges] : ranges);
    // #766: append AFTER a function_call wedges the marker between the call and
    // its output once the client records it → strict backends reject ("No tool
    // output found"). Insert before the first tool call so pairs stay adjacent.
    let insertAt = out.length;
    for (let i = 0; i < out.length; i++) {
        const t = (out[i] as { type?: string })?.type;
        if (typeof t === "string" && (t.endsWith("_call") || t === "mcp_approval_request")) { insertAt = i; break; }
    }
    out.splice(insertAt, 0, markerItem);
    return { ...current, output: out };
}

export async function compressLoopResponsesJson(
    initialResponse: Record<string, unknown>,
    ctx: CompressLoopResponsesCtx,
    requestBody: Record<string, unknown>,
    requestOptions: RequestOptions,
): Promise<Record<string, unknown>> {
    let current = initialResponse;
    for (let loopCount = 1; loopCount <= MAX_LOOP_ROUNDS; loopCount++) {
        ctx.signal?.throwIfAborted();
        current = stripResponsesText(current);
        const { proxyCalls, visible, replay, requiresRelay } = responsesJsonOutput(current);
        if (!proxyCalls.length) return current;
        if (requiresRelay || !proxyCalls.some(call => MUTATING_PROXY_TOOLS.has(call.name))) {
            return surfaceProxyJson({ ...current, output: visible }, proxyCalls, ctx);
        }
        let inputItems: ResponseInputItem[] = Array.isArray(requestBody.input) ? [...requestBody.input]
            : typeof requestBody.input === "string" ? [{ type: "message", role: "user", content: requestBody.input }] : [];
        // #3400: the loop re-request resends the client's RAW input items (big
        // images intact) — run the same egress pass the steady path applies so
        // the upstream keeps seeing the identical downscaled bytes (the shared
        // encode cache makes this byte-stable across rounds).
        inputItems = (await applyImageRescaleItems(inputItems, {
            session: ctx.session,
            sessionId: ctx.session.id,
            log: (lvl, msg) => ctx.log(`[${lvl}] ${msg}`),
            maxDim: imageRescaleMaxDim(),
            toolArmed: imageRescaleToolArmed(ctx.session),
        })) as ResponseInputItem[];
        for (const item of replay) inputItems.push(item);
        for (const call of proxyCalls) {
            ctx.signal?.throwIfAborted();
            const { args, rawArgs } = decodeCall(call);
            const toolResult = await runLocked(ctx, () =>
                executeProxyToolAsync(call.name, args, ctx, call.callId, rawArgs, ctx.signal));
            ctx.signal?.throwIfAborted();
            ctx.log(`[acp-proxy: responses JSON ${call.name} completed (len=${toolResult.text.length})]`);
            if (ctx.visibilityMarkers !== false) inputItems.push({ type: "message", role: "user", content: buildVisibilityMarker(call.name, toolResult.text) });
        }
        // #1097: retrieval injections ride the re-request after their ack —
        // as user items (bili's own artifacts take the #377-sanctioned user
        // voice from birth; input_text is the user-side part convention).
        ctx.signal?.throwIfAborted();
        for (const injection of drainPendingRetrievals(ctx.session)) {
            inputItems.push({ type: "message", role: "user", content: [{ type: "input_text", text: injection.text }] });
        }
        // #4166: no blanket re-voicing on this path. Everything bili pushes
        // above is born user; the resent client items keep their own voices —
        // client-origin mid system/developer is conversation data now (it
        // re-rides verbatim exactly as the client sent it; a strict backend's
        // rejection of it is the client's own shape, honestly forwarded). The
        // #1999 carrier concern does not apply here: this re-request is built
        // from the RAW client input, which never contains kernel carriers.
        requestBody.input = mergeAdjacentConfigurationUpdates(hoistTrappedToolItems(inputItems));
        let roundBody: string | Buffer = JSON.stringify(requestOptions.wireTransform ? requestOptions.wireTransform(requestBody) : requestBody);
        // #6003 phase 2: user egress-transform pipeline before the re-sign so the
        // signature covers the shipped bytes.
        ctx.signal?.throwIfAborted();
        if (requestOptions.egress) roundBody = await requestOptions.egress(roundBody);
        ctx.signal?.throwIfAborted();
        requestOptions.resign?.(requestOptions.headers, roundBody);
        ctx.signal?.throwIfAborted();
        const result = await fetchWithRetry(requestOptions.url, {
            method: "POST",
            headers: requestOptions.headers,
            body: roundBody,
            ...(ctx.proxyUrl ? { dispatcher: proxyDispatcher(ctx.proxyUrl) } : {}),
        }, undefined, ctx.signal, (info) => {
            // #189: correlate the rejection with the rewrite that preceded it.
            const lc = lastCompressSuffix(ctx.session.lastCompress);
            ctx.log(`[acp-proxy: responses upstream rejected replay (HTTP ${info.status}); likely provider risk-control — retrying in ${info.delayMs}ms (attempt ${info.attempt}/${info.maxAttempts})${lc}]`);
            loggerLog("warn", `[acp-compress-responses] upstream rejected replay (HTTP ${info.status}); retrying in ${info.delayMs}ms (attempt ${info.attempt}/${info.maxAttempts})${lc}`);
        }).catch((e) => {
            if (e instanceof UpstreamHttpError) {
                const suffix = e.attempts > 1 ? ` after ${e.attempts} attempt(s)` : "";
                ctx.log(`[acp-proxy: responses compress loop upstream error ${e.status}${suffix}]`);
                loggerLog("error", `[acp-compress-responses] upstream error ${e.status}${suffix}`);
            }
            throw e;
        });
        try {
            current = await result.response.json() as Record<string, unknown>;
            ctx.signal?.throwIfAborted();
        } finally {
            result.clearTimer();
        }
    }
    ctx.log(`[acp-proxy: responses JSON compress loop limit (${MAX_LOOP_ROUNDS}) reached]`);
    return current;
}
