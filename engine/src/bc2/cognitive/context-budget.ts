export interface Limits {
    readonly window: number;
    readonly output: number;
    readonly margin: number;
    readonly maxInput?: number;
    readonly maxOutput?: number;
}

const states = ["NORMAL", "PREPARE", "COMPACT", "EMERGENCY"] as const;
type State = (typeof states)[number];

export function inspectBudget(input: number, limits: Limits, previous: State = "NORMAL") {
    const { window, output, margin, maxInput = window, maxOutput = window } = limits;
    if (
        ![input, window, output, maxInput, maxOutput].every((n) => Number.isSafeInteger(n) && n > 0) ||
        !Number.isSafeInteger(margin) ||
        margin < 0 ||
        output > maxOutput ||
        output >= window
    )
        return null;
    const capacity = Math.min(maxInput, window - output - margin);
    if (capacity <= 0) return null;
    const old = states.indexOf(previous);
    const level = [60, 80, 90].filter(
        (threshold, i) => BigInt(input) * 100n >= BigInt(capacity) * BigInt(threshold - (old > i ? 5 : 0)),
    ).length;
    return { capacity, fits: input <= capacity, state: states[level] };
}

// Local observations of measured transport attempts. A session is an
// identity, never a caller-provided string. Each orchestrator owns a
// fixed registry of at most 256 deployment symbols.
export class BudgetMetrics {
    readonly #previous = new WeakMap<object, Map<symbol, State>>();
    readonly #counts = { NORMAL: 0, PREPARE: 0, COMPACT: 0, EMERGENCY: 0, exceeded: 0, unmeasured: 0 };

    unmeasured() {
        if (this.#counts.unmeasured < Number.MAX_SAFE_INTEGER) this.#counts.unmeasured++;
    }

    record(input: number, limits: Limits, session?: object, deployment?: symbol) {
        const history = session && deployment ? this.#previous.get(session) : undefined;
        const reading = inspectBudget(input, limits, deployment && history?.get(deployment));
        if (!reading) return;
        if (session && deployment) {
            const next = history ?? new Map<symbol, State>();
            next.set(deployment, reading.state);
            if (!history) this.#previous.set(session, next);
        }
        const { state, fits } = reading;
        if (this.#counts[state] < Number.MAX_SAFE_INTEGER) this.#counts[state]++;
        if (!fits && this.#counts.exceeded < Number.MAX_SAFE_INTEGER) this.#counts.exceeded++;
    }

    get snapshot() {
        return Object.freeze({ ...this.#counts });
    }
}
