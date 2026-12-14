import { ProviderCacheMetrics, type ProviderCacheGrant } from "../compression/provider-cache.js";
import type { ProxyOptions } from "../../config.js";
import { CompactionQueue, summaryPool } from "../compression/async-compaction.js";
import { recover, type Recovery } from "../compression/emergency-recovery.js";
import { evidenceBudget, withWireBudget } from "../wire-budget.js";
import { modelRouter, type RoutingPolicy } from "./model-router.js";
import { BudgetMetrics } from "./context-budget.js";
import { deploymentMeter, type Deployment } from "./deployment-meter.js";

type Plan = Omit<Recovery, "limits" | "count"> & { endpoint: string };

export function createContextOrchestrator(
    profiles: readonly Deployment[],
    { preflightTimeoutMs = 30000, budgetMetrics = false, providerCacheMetrics, modelRouting, prioritizePreflight = false }: {
        preflightTimeoutMs?: number;
        budgetMetrics?: boolean;
        modelRouting?: RoutingPolicy;
        providerCacheMetrics?: ProviderCacheGrant;
        prioritizePreflight?: boolean;
    } = {},
) {
    if (typeof budgetMetrics !== "boolean" || typeof prioritizePreflight !== "boolean") throw new Error("BUDGET_EXCEEDED");
    const priority = prioritizePreflight ? { started: 0, advanced: 0 } : undefined;
    const metrics = budgetMetrics ? new BudgetMetrics() : undefined;
    if (!Number.isInteger(preflightTimeoutMs) || preflightTimeoutMs < 1 || preflightTimeoutMs > 30000)
        throw new Error("BUDGET_EXCEEDED");
    const meter = deploymentMeter(profiles);
    const cache = providerCacheMetrics === undefined ? undefined : new ProviderCacheMetrics(providerCacheMetrics);
    const queue = new CompactionQueue();
    function run<T>(callback: () => T, responseStarted?: () => boolean) {
        return withWireBudget(meter, callback, responseStarted, preflightTimeoutMs, metrics, cache, priority);
    }
    async function prepare(plan: Plan) {
        const started = performance.now();
        const { endpoint, body, signal, stage, rounds, timeoutMs } = plan;
        if (signal.aborted) return { ok: false, code: "CANCELLED", rounds: 0 } as const;
        const duration = timeoutMs ?? preflightTimeoutMs;
        if (!Number.isInteger(duration) || duration < 1 || duration > 30000)
            return { ok: false, code: "BUDGET_EXCEEDED", rounds: 0 } as const;
        const timeout = Math.min(duration, preflightTimeoutMs);
        if (performance.now() >= started + timeout)
            return { ok: false, code: "CANCELLED", rounds: 0 } as const;
        const first = meter(endpoint, body);
        if (signal.aborted || performance.now() >= started + timeout)
            return { ok: false, code: "CANCELLED", rounds: 0 } as const;
        if (!first) return { ok: false, code: "BUDGET_EXCEEDED", rounds: 0 } as const;
        const model = JSON.parse(body).model;
        return run(() =>
            recover(
                {
                    body,
                    signal,
                    stage,
                    rounds,
                    timeoutMs: timeout,
                    limits: first.limits,
                    count(candidate) {
                        if (candidate === body) return first.input;
                        const m = meter(endpoint, candidate);
                        if (!m || m.limits.output !== first.limits.output || JSON.parse(candidate).model !== model)
                            return NaN;
                        return m.input;
                    },
                },
                started,
            ),
        );
    }
    async function listen(options: ProxyOptions) {
        const { startServer } = await import("../../server.js");
        return startServer(options, { run });
    }
    return Object.freeze({
        queue,
        route: modelRouter(meter, modelRouting),
        prepare,
        evidenceBudget: (endpoint: string, body: string, overhead: number) =>
            evidenceBudget(meter, endpoint, body, overhead),
        run,
        listen,
        get providerCostUsd() {
            return cache?.cost;
        },
        get providerCacheStats() {
            return cache?.snapshot;
        },
        get budgetStats() {
            return metrics?.snapshot;
        },
        get summaryStats() {
            return summaryPool.stats;
        },
        get preflightQueueStats() {
            return priority && Object.freeze({ ...priority });
        },
    });
}
