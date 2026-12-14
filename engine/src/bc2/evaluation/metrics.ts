const outcomes = ["success", "incorrect", "timeout", "overflow", "denied", "error"] as const;
export type Observation = Readonly<{
    caseId: string;
    outcome: (typeof outcomes)[number];
    wallUs: number;
    costMicroUsd: number | null;
}>;

export function requireValid(condition: unknown): asserts condition {
    if (!condition) throw Error("INVALID_COMPARISON");
}
export function fields(value: object, keys: string[]) {
    requireValid(
        Object.getPrototypeOf(value) === Object.prototype &&
            Reflect.ownKeys(value).length === keys.length &&
            keys.every((k) => Object.hasOwn(Object.getOwnPropertyDescriptor(value, k) ?? {}, "value")),
    );
}
export function observations(rows: readonly Observation[], cases: Set<string>) {
    requireValid(Array.isArray(rows) && rows.length <= cases.size);
    const byCase = new Map<string, Observation>();
    for (const entry of rows) {
        fields(entry, ["caseId", "outcome", "wallUs", "costMicroUsd"]);
        const { caseId, outcome, wallUs, costMicroUsd } = entry;
        requireValid(
            cases.has(caseId) &&
                !byCase.has(caseId) &&
                outcomes.includes(outcome) &&
                Number.isSafeInteger(wallUs) &&
                wallUs >= 0 &&
                (costMicroUsd === null || (Number.isSafeInteger(costMicroUsd) && costMicroUsd >= 0)),
        );
        byCase.set(caseId, { caseId, outcome, wallUs, costMicroUsd });
    }
    return byCase;
}

export function summarize(rows: readonly Observation[], planned: number) {
    const failures = { timeout: 0, overflow: 0, denied: 0, error: 0 };
    let success = 0,
        scored = 0,
        wall = 0,
        cost = 0,
        unpriced = 0;
    const durations: number[] = [];
    for (const { outcome, wallUs, costMicroUsd } of rows) {
        if (outcome === "success") success++;
        if (outcome === "success" || outcome === "incorrect") scored++;
        else failures[outcome]++;
        wall += wallUs;
        durations.push(wallUs);
        if (costMicroUsd === null) unpriced++;
        else cost += costMicroUsd;
        requireValid(Number.isSafeInteger(cost) && Number.isSafeInteger(wall));
    }
    durations.sort((a, b) => a - b);
    const rank = (p: number) => durations[Math.ceil(p * durations.length) - 1];
    const totalMicroUsd = unpriced || !rows.length ? null : cost;
    return {
        planned,
        scored,
        success,
        failed: rows.length - scored,
        notRun: planned - rows.length,
        failures,
        unpriced,
        accuracy: rows.length ? success / planned : null,
        totalMicroUsd,
        costPerSuccessMicroUsd: totalMicroUsd !== null && success ? totalMicroUsd / success : null,
        totalWallUs: rows.length ? wall : null,
        wallUs: rows.length ? { p50: rank(0.5), p95: rank(0.95), p99: rank(0.99) } : null,
    };
}
