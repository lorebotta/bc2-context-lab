import type { VersionedPrices } from "./compression/usage-cost.js";
import type { CacheReceipt, ProviderCacheMetrics } from "./compression/provider-cache.js";
import type { WireProtocol } from "../util.js";
import { summaryPool, type PreflightQueueMetrics } from "./compression/async-compaction.js";
import { createHash } from "node:crypto";
import { inspectContextOverflow, normalizeUpstreamOrigin } from "../util.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { toUSVString } from "node:util";
import { isUtf8 } from "node:buffer";
import { inspectBudget, type BudgetMetrics, type Limits } from "./cognitive/context-budget.js";
import type { deploymentMeter } from "./cognitive/deployment-meter.js";

type Binding = { session: object; max?: number };
type Meter = ((
    url: string,
    body: string,
    binding?: Binding,
) => {
    forecast?: number;
    authorize?: () => boolean;
    observe?: (billed: number) => void;
    input: number;
    limits: Limits;
    deployment?: symbol;
    prices?: Readonly<VersionedPrices>;
    protocol?: WireProtocol;
    model?: string;
} | null) & { canResolve?: (endpoint: string) => boolean };
interface Run {
    meter: Meter;
    metrics?: BudgetMetrics;
    cache?: ProviderCacheMetrics;
    priority?: PreflightQueueMetrics;
    binding?: Binding;
    session?: object;
    stream?: { url: string; next?: Run["pair"] };
    pair?: {
        url: string;
        fingerprint: string;
        credential?: string;
        attempt?: symbol;
        protocol?: WireProtocol;
        firstText?: (protocol: WireProtocol) => void;
        report?: (sample: CacheReceipt) => void;
        observe?: (billed: number) => void;
    };
    responseStarted?: () => boolean;
    pending: number;
    rejected?: { input: number; fingerprint: string; url: string; deployment?: symbol; output: number };
    spent: boolean;
    timeoutMs: number;
    work?: { capacityDenied?: true; deadline: number; rounds: number; calls: number; signal: AbortSignal };
}
const scope = new AsyncLocalStorage<Run>();

// Confirmed context rejections survive a client retry, but only inside the
// same orchestrator, live session object and pinned deployment. Keep no body
// or provider text. The registry limits each meter to 256 identities.
const refused = new WeakMap<Meter, WeakMap<object, Map<symbol, Set<string>>>>();
function rememberRejection(meter: Meter, session: object, deployment: symbol, fingerprint: string) {
    const sessions = refused.get(meter) ?? new WeakMap<object, Map<symbol, Set<string>>>();
    const profiles = sessions.get(session) ?? new Map<symbol, Set<string>>();
    const recent = profiles.get(deployment) ?? new Set<string>();
    recent.delete(fingerprint);
    if (recent.size === 8) recent.delete(recent.values().next().value!);
    recent.add(fingerprint);
    profiles.set(deployment, recent);
    sessions.set(session, profiles);
    refused.set(meter, sessions);
}

export class WireBudgetError extends Error {
    constructor(readonly code: "BUDGET_EXCEEDED" | "PROVIDER_LIMIT" | "SCOPE_DENIED") {
        super(code);
    }
}

function denied(): never {
    throw new WireBudgetError("BUDGET_EXCEEDED");
}

export function withWireBudget<T>(
    meter: Meter,
    run: () => T,
    responseStarted?: () => boolean,
    timeoutMs = 30000,
    metrics?: BudgetMetrics,
    cache?: ProviderCacheMetrics,
    priority?: PreflightQueueMetrics,
): T {
    if (
        !Number.isInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > 30000 ||
        typeof meter !== "function" ||
        scope.getStore()
    )
        return denied();
    return scope.run({ meter, metrics, cache, priority, responseStarted, timeoutMs, pending: 0, spent: false }, run);
}

export function bindUsageSession(session: object, policy?: { disabled?: boolean; max?: number }) {
    const state = scope.getStore();
    if (!state) return;
    state.pair = undefined;
    state.stream = undefined;
    state.session = session;
    state.binding = policy?.disabled ? undefined : { session, max: policy?.max };
}

// A decoder takes exclusive ownership before a refetch can replace the
// transport slot. The original billing/calibration callback stays in place.
export function claimWireStream(session: object, protocol: WireProtocol, origin: string | undefined) {
    const state = scope.getStore();
    if (state?.binding?.session !== session) return;
    const pair = state.stream ? state.stream.next : state.pair;
    if (!pair?.report || !pair.firstText || pair.protocol !== protocol ||
        !origin || normalizeUpstreamOrigin(pair.url) !== normalizeUpstreamOrigin(origin)) return;
    const { firstText, report } = pair;
    pair.report = pair.firstText = undefined;
    const stream = (state.stream ??= { url: pair.url });
    stream.next = undefined;
    return {
        firstText: () => firstText(protocol),
        report: (sample: CacheReceipt) => {
            if (scope.getStore() === state && state.stream === stream) report(sample);
        },
    };
}

export function captureWireContinuation(session: object, url: string, body: string | Buffer, credential?: string) {
    const state = scope.getStore();
    if (state?.binding?.session !== session || state.stream?.url !== url || !state.cache?.authorized()) return;
    state.stream.next = { url, fingerprint: createHash("sha256").update(body).digest("hex") };
    if (credential && /^sha256:[a-f0-9]{12}$/.test(credential)) state.stream.next.credential = credential;
}

// Relay owns the pending pair. The transport arms it only for the bytes
// actually sent, then the matching cache capture can settle it once.
export function captureWireUsage(session: object, url: string, body: string, credential?: string) {
    const state = scope.getStore();
    if (!state?.binding || state.binding.session !== session) return;
    const pair: NonNullable<Run["pair"]> = { url, fingerprint: createHash("sha256").update(body).digest("hex") };
    if (state.cache && credential && /^sha256:[a-f0-9]{12}$/.test(credential)) pair.credential = credential;
    state.stream = undefined;
    state.pair = pair;
    const billedOnce = (billed: number) => {
        if (state.pair !== pair) return;
        state.pair = undefined;
        pair.observe?.(billed);
    };
    const report = state.cache?.authorized() ? (sample: CacheReceipt) => {
        if (state.pair === pair) pair.report?.(sample);
    } : undefined;
    return Object.assign(billedOnce, { report });
}

export function boundContextSession(session: object): boolean {
    return scope.getStore()?.session === session;
}

export function inContextScope(): boolean {
    return scope.getStore() !== undefined;
}

// A buffered JSON reply may already have executed local tools. Delaying
// HTTP headers until it settles must not reopen the transport retry window.
export function markBufferedReplyStarted(): void {
    const state = scope.getStore();
    if (state) state.responseStarted = () => true;
}

export function mayResolveTunnel(endpoint: string): boolean {
    const state = scope.getStore();
    return !state || state.meter.canResolve?.(endpoint) === true;
}

export function boundedAttempts(configured: number) {
    const state = scope.getStore();
    if (!state) return configured;
    // Transport retry would use the same bytes. Once a size rejection is
    // known, leave recovery to the caller that can render a smaller request.
    return state.rejected || state.responseStarted?.() ? 1 : Math.min(configured, 3);
}

export function enforceWireBudget(url: string, options: Omit<RequestInit, "dispatcher">) {
    const state = scope.getStore();
    if (!state) return;
    const { meter } = state;
    const { body } = options;
    if (body == null && ["GET", "HEAD"].includes((options.method ?? "GET").toUpperCase()))
        throw new WireBudgetError("SCOPE_DENIED");
    const work = preflightBudget();
    const metrics = work ? undefined : state.metrics;
    const unmeasured = () => {
        metrics?.unmeasured();
        return denied();
    };
    let wire: string;
    if (typeof body === "string" && Buffer.byteLength(body) <= 32 * 1024 ** 2 && toUSVString(body) === body)
        wire = body;
    else if (Buffer.isBuffer(body) && body.length <= 32 * 1024 ** 2 && isUtf8(body)) wire = body.toString("utf8");
    else return unmeasured();
    let measured: ReturnType<Meter>;
    let decision: ReturnType<typeof inspectBudget>;
    try {
        measured =
            !wire || new Headers(options.headers).has("content-encoding") ? null : meter(url, wire, state.binding);
        decision = measured && inspectBudget(measured.input, measured.limits);
    } catch {
        return unmeasured();
    }
    if (!measured || !decision) return unmeasured();
    // Authorization is independent of budget and usage calibration.
    // Re-check after local rendering/counting and before the transport.
    if (measured.authorize && !measured.authorize()) throw new WireBudgetError("SCOPE_DENIED");
    const { observe } = measured;
    // Keep hysteresis advisory. It never grants permission to forward.
    metrics?.record(measured.input, measured.limits, state.binding?.session, measured.deployment);
    if (!decision.fits) return denied();
    const {
        input,
        deployment,
        limits: { output },
    } = measured;
    const fingerprint = createHash("sha256").update(wire).digest("hex");
    // Capture at send time. Separate summary and main dispatches in the
    // same bounded set so a delayed response cannot poison another lane.
    const session = state.session;
    const historyKey = work ? "s:" + fingerprint : fingerprint;
    if (
        (session && deployment && refused.get(meter)?.get(session)?.get(deployment)?.has(historyKey)) ||
        state.pending ||
        state.spent ||
        (state.rejected &&
            (state.responseStarted?.() ||
                url !== state.rejected.url ||
                deployment !== state.rejected.deployment ||
                output !== state.rejected.output ||
                input >= state.rejected.input ||
                fingerprint === state.rejected.fingerprint))
    )
        throw new WireBudgetError("PROVIDER_LIMIT");
    if (work) {
        if (work.calls >= 4 || preflightExpired()) return denied();
        work.calls++;
        options.signal = options.signal ? AbortSignal.any([options.signal, work.signal]) : work.signal;
    }
    if (state.rejected) state.spent = true;
    options.body = wire;
    options.redirect = "manual";
    const pair = state.pair;
    const target = state.stream ? state.stream.next : pair;
    const attempt = (pair || target) && Symbol();
    if (pair) {
        pair.observe = undefined;
        pair.attempt = attempt;
    }
    if (target) {
        target.report = undefined;
        target.firstText = undefined;
        target.attempt = attempt;
    }
    const matched = pair && !work && pair.url === url && pair.fingerprint === fingerprint;
    const observer = target && !work && target.url === url && target.fingerprint === fingerprint &&
        session && deployment && measured.protocol && measured.model
        ? state.cache?.dispatch(session, deployment, measured.protocol, measured.model, wire, target.credential, measured.prices)
        : undefined;
    return (response: Response) => {
        if (
            matched &&
            pair.attempt === attempt &&
            (response.ok || response.status === 400 || response.status === 413)
        ) {
            pair.observe = observe;
        }
        if (response.ok && observer && target && target.attempt === attempt) {
            target.report = observer.report;
            target.firstText = observer.firstText;
            target.protocol = measured.protocol;
        }
        const status = response.status;
        if (status === 413) state.rejected = { input, fingerprint, url, deployment, output };
        // A gateway can relay a model's context verdict under 5xx. Keep the
        // original status and bytes, and never retry before classification.
        if ((status !== 400 && status !== 413 && status < 500) || !response.body) return response.body;
        state.pending++;
        const prefix = Buffer.alloc(16384);
        let length = 0;
        let truncated = false;
        return response.body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
                transform(chunk, controller) {
                    const n = Math.min(chunk.length, prefix.length - length);
                    prefix.set(chunk.subarray(0, n), length);
                    length += n;
                    truncated ||= n < chunk.length;
                    controller.enqueue(chunk);
                },
                flush() {
                    const confirmed =
                        !truncated && inspectContextOverflow(status, prefix.toString("utf8", 0, length)).isOverflow;
                    if (truncated || confirmed) state.rejected = { input, fingerprint, url, deployment, output };
                    if (confirmed && session && deployment) rememberRejection(meter, session, deployment, historyKey);
                    state.pending--;
                },
            }),
        );
    };
}

export function routingBinding(meter: ReturnType<typeof deploymentMeter>) {
    const state = scope.getStore();
    if (state && state.meter !== meter) return false;
    return state?.binding;
}

// Advisory only. A host may tighten the evidence allowance using the
// current session's calibration. This neither admits nor settles a send.
export function evidenceBudget(
    meter: ReturnType<typeof deploymentMeter>,
    endpoint: string,
    body: string,
    overhead: number,
) {
    const state = scope.getStore();
    if (
        (state && state.meter !== meter) ||
        typeof body !== "string" ||
        typeof endpoint !== "string" ||
        !Number.isSafeInteger(overhead) ||
        overhead < 0
    )
        return null;
    const reading = meter(endpoint, body, state?.binding);
    if (!reading) return null;
    const input = Math.max(reading.input, reading.forecast);
    const budget = inspectBudget(input, reading.limits);
    if (!budget || budget.capacity - input <= overhead) return null;
    return Object.freeze({
        deployment: reading.deployment,
        tokenizer: reading.tokenizer,
        request: createHash("sha256").update(body).digest("hex"),
        maxTokens: Math.min(65536, budget.capacity - input - overhead),
    });
}

export function deploymentCapacity(url: () => string, body: string | Buffer) {
    const state = scope.getStore();
    if (!state) return;
    try {
        const wire = typeof body === "string" ? body : body.toString("utf8");
        const measured = state.meter(url(), wire, state.binding);
        if (!measured) return null;
        const budget = inspectBudget(measured.input, measured.limits);
        return (
            budget && {
                ...budget,
                input: measured.input,
                forecast: measured.forecast ?? measured.input,
                output: measured.limits.output,
                deployment: measured.deployment,
            }
        );
    } catch {
        return null;
    }
}

export function preflightDeadline() {
    const state = scope.getStore();
    if (state) return state.work?.deadline ?? performance.now() + state.timeoutMs;
}

const folding = new AsyncLocalStorage<boolean>();
export function underPreflightBudget<T>(run: () => T, lifetime?: AbortSignal, end = Infinity): T {
    const state = scope.getStore();
    if (!state) return run();
    if (!state.work) {
        const now = performance.now();
        const deadline = Math.min(now + state.timeoutMs, end);
        state.work = {
            rounds: 0,
            calls: 0,
            deadline,
            signal: AbortSignal.timeout(Math.max(0, Math.ceil(deadline - now))),
        };
    }
    if (lifetime) state.work.signal = AbortSignal.any([state.work.signal, lifetime]);
    return folding.run(true, run);
}

// An abort timer cannot run during synchronous tokenization or rendering.
export function preflightExpired() {
    const work = scope.getStore()?.work;
    return !!work && (work.signal.aborted || performance.now() >= work.deadline);
}

export function preflightBudget() {
    return folding.getStore() ? scope.getStore()?.work : undefined;
}

export async function acquireSummary(session: string, url: string, body: string, signal: AbortSignal) {
    const state = scope.getStore();
    const work = preflightBudget();
    if (!state || !work || preflightExpired() || signal.aborted || work.calls >= 4) return null;
    const measured = state.meter(url, body);
    if (preflightExpired() || !measured || !inspectBudget(measured.input, measured.limits)?.fits) return null;
    return summaryPool.acquire(
        {
            scope: "preflight",
            session,
            id: createHash("sha256").update(url).update("\0").update(body).digest("hex"),
            tokens: measured.input,
            bytes: Buffer.byteLength(body),
        },
        AbortSignal.any([signal, work.signal]),
        () => {
            work.capacityDenied = true;
        },
        state.priority,
    );
}
