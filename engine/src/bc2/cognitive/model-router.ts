import { createHash } from "node:crypto";
import { ceilingMicroUsd } from "../compression/usage-cost.js";
import { safeForContext } from "../security/memory-policy.js";
import { routingBinding } from "../wire-budget.js";
import { inspectBudget } from "./context-budget.js";
import type { deploymentMeter } from "./deployment-meter.js";

type Meter = ReturnType<typeof deploymentMeter>;
type Task = "summary" | "reasoning" | "embedding";
interface Route {
    id: string;
    endpoint: string;
    model: string;
    modelVersion: string;
    tasks: readonly Task[];
}
export interface RoutingPolicy {
    scope: symbol;
    currentScope(): symbol | null;
    routes: readonly Route[];
}
type Request =
    | { task: "literal" | "count" }
    | {
          task: Task;
          candidates: readonly { id: string; body: string }[];
          maxMicroUsd: number;
          remote?: string;
      };
type Model = {
    kind: "model";
    id: string;
    modelVersion: string;
    priceVersion: string;
    remote: boolean;
    request: string;
    maxMicroUsd: number;
};
const label = (s: string) => typeof s === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(s) && safeForContext(s);
type Pin = NonNullable<ReturnType<Meter["pin"]>>;

function registry(meter: Meter, policy: RoutingPolicy) {
    const routes = new Map<string, Route & Pin>();
    const seen = new Set<symbol>();
    try {
        const { scope } = policy;
        const current = policy.currentScope.bind(policy);
        if (
            typeof scope !== "symbol" ||
            !Array.isArray(policy.routes) ||
            !policy.routes.length ||
            policy.routes.length > 256
        )
            throw Error();
        for (const entry of policy.routes) {
            const { id, endpoint, model, modelVersion, tasks } = entry;
            const pin = meter.pin(endpoint, model);
            if (
                !pin ||
                seen.has(pin.identity) ||
                routes.has(id) ||
                !label(id) ||
                !label(modelVersion) ||
                !Array.isArray(tasks) ||
                !tasks.length ||
                tasks.length > 3 ||
                !tasks.every((t) => ["summary", "reasoning", "embedding"].includes(t))
            )
                throw Error();
            seen.add(pin.identity);
            routes.set(id, { ...pin, id, endpoint, model, modelVersion, tasks: [...tasks] });
        }
        return {
            routes,
            active: () => {
                const value: unknown = current();
                if (value instanceof Promise) void value.catch(() => {});
                return scope === value;
            },
        };
    } catch {
        throw new Error("PROVIDER_LIMIT");
    }
}

// Advisory only. No transport, model substitution, implicit remote fallback,
// request cache or spend authority. Candidates are complete host-built bodies.
export function modelRouter(meter: Meter, policy?: RoutingPolicy) {
    const pinned = policy === undefined ? undefined : registry(meter, policy);
    return function route(input: Request) {
        try {
            const binding = routingBinding(meter);
            if (!pinned || binding === false || !pinned.active()) return null;
            const { task } = input;
            if (task === "literal" || task === "count")
                return Object.freeze({ kind: "tool" as const, task, maxMicroUsd: 0 });
            if (!("candidates" in input)) return null;
            const { candidates, remote, maxMicroUsd } = input;
            if (
                !Array.isArray(candidates) ||
                !candidates.length ||
                candidates.length > 8 ||
                !Number.isSafeInteger(maxMicroUsd) ||
                maxMicroUsd < 0 ||
                (remote !== undefined && (!label(remote) || candidates.length !== 1))
            )
                return null;
            let remaining = 8 * 1024 ** 2;
            const seen = new Set<string>();
            const plans = [];
            for (const { id, body } of candidates) {
                const target = pinned.routes.get(id);
                if (
                    !target ||
                    seen.has(id) ||
                    typeof body !== "string" ||
                    body.length > remaining ||
                    (remaining -= Buffer.byteLength(body)) < 0
                )
                    return null;
                seen.add(id);
                if (!target.tasks.includes(task)) continue;
                if (target.permit ? remote !== id : remote !== undefined) return null;
                const request = JSON.parse(body);
                if (request?.model !== target.model || !safeForContext(request) || JSON.stringify(request) !== body)
                    return null;
                plans.push({ target, body, request });
            }
            let best: { model: Model; authorize?: () => boolean } | undefined;
            for (const { target, body, request } of plans) {
                if (target.permit && !target.permit(request)) return null;
                if (!pinned.active()) return null;
                const reading = meter(target.endpoint, body, binding);
                if (!pinned.active()) return null;
                if (!reading?.prices || reading.deployment !== target.identity) continue;
                const n = Math.max(reading.input, reading.forecast);
                if (!inspectBudget(n, reading.limits)?.fits) continue;
                const price = ceilingMicroUsd(reading.prices, n, reading.limits.output);
                if (price > BigInt(maxMicroUsd) || (best && price >= BigInt(best.model.maxMicroUsd))) continue;
                best = {
                    model: {
                        kind: "model",
                        id: target.id,
                        modelVersion: target.modelVersion,
                        priceVersion: reading.prices.version,
                        remote: !!target.permit,
                        request: createHash("sha256").update(body).digest("hex"),
                        maxMicroUsd: Number(price),
                    },
                    authorize: reading.authorize,
                };
            }
            if (!best || (best.authorize && !best.authorize()) || !pinned.active()) return null;
            return Object.freeze(best.model);
        } catch {
            return null;
        }
    };
}
