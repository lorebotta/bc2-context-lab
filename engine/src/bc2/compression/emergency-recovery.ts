import { underPreflightBudget } from "../wire-budget.js";
import { inspectBudget, type Limits } from "../cognitive/context-budget.js";

interface StagedFold {
    readonly body: string;
    commit(signal: AbortSignal): Promise<boolean>;
}

export interface Recovery {
    readonly body: string;
    readonly limits: Limits;
    readonly signal: AbortSignal;
    readonly rounds?: number;
    readonly timeoutMs?: number;
    count(body: string, signal: AbortSignal): number | Promise<number>;
    stage(body: string, signal: AbortSignal): Promise<StagedFold | null>;
}

type Failure = "BUDGET_EXCEEDED" | "STALE_REVISION" | "CANCELLED" | "INTEGRITY_ERROR";
type Result = { ok: true; body: string; input: number; rounds: number } | { ok: false; code: Failure; rounds: number };

export async function recover(plan: Recovery, started = performance.now()): Promise<Result> {
    let rounds = 0;
    const fail = (code: Failure): Result => ({ ok: false, code, rounds });
    const { timeoutMs = 30000, rounds: cap = 4 } = plan;
    const limits = { ...plan.limits };
    if (
        !Number.isInteger(cap) ||
        cap < 0 ||
        cap > 16 ||
        !Number.isInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > 30000 ||
        !inspectBudget(1, limits)
    )
        return fail("BUDGET_EXCEEDED");
    const controller = new AbortController();
    const signal = AbortSignal.any([plan.signal, controller.signal]);
    if (signal.aborted) return fail("CANCELLED");
    const end = Math.min(started, performance.now()) + timeoutMs;
    const remaining = end - performance.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return fail("CANCELLED");
    const timer = setTimeout(() => controller.abort(), Math.ceil(remaining));
    const cancelled = new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("CANCELLED")), { once: true });
    });
    function check() {
        if (performance.now() >= end) controller.abort();
        signal.throwIfAborted();
    }
    const run = async (): Promise<Result> => {
        let body = plan.body;
        check();
        if (!body) return fail("INTEGRITY_ERROR");
        const count = plan.count;
        check();
        let input = await count.call(plan, body, signal);
        for (;;) {
            check();
            const budget = inspectBudget(input, limits);
            if (!budget) return fail("BUDGET_EXCEEDED");
            if (budget.fits) return { ok: true, body, input, rounds };
            if (rounds >= cap) return fail("BUDGET_EXCEEDED");
            const stage = plan.stage;
            check();
            const fold = await stage.call(plan, body, signal);
            check();
            const candidate = fold?.body;
            check();
            if (!fold || !candidate || candidate === body) return fail("BUDGET_EXCEEDED");
            const next = await count.call(plan, candidate, signal);
            check();
            if (!inspectBudget(next, limits) || next >= input) return fail("BUDGET_EXCEEDED");
            // Host accessors can cancel or consume the deadline before the timer runs.
            const commit = fold.commit;
            check();
            if ((await commit.call(fold, signal)) !== true) return fail("STALE_REVISION");
            rounds++;
            body = candidate;
            input = next;
        }
    };
    try {
        return await Promise.race([underPreflightBudget(run, signal, end), cancelled]);
    } catch {
        return fail(signal.aborted || performance.now() >= end ? "CANCELLED" : "INTEGRITY_ERROR");
    } finally {
        clearTimeout(timer);
        controller.abort();
    }
}
