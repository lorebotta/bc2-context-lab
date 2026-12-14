import { fields, observations, requireValid, summarize, type Observation } from "./metrics.js";

type Arm = Readonly<{
    conditions: string;
    treatment: string;
    seed: number;
    rows: readonly Observation[];
}>;
type Comparison = Readonly<{ cases: readonly string[]; baseline: Arm; variant: Arm }>;
const digest = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const reduction = (a: number | null, b: number | null) => (a === null || b === null || !a ? null : 1 - b / a);

// Sample whole pairs in manifest order. The seed belongs to this comparison,
// never to the process-wide RNG. Only anonymous numerical deltas leave here.
function intervals(accuracy: number[], wall: number[], seed: number) {
    const n = accuracy.length;
    if (n < 2) return { accuracyDelta95: null, wallDeltaUs95: null };
    const scores = [],
        times = [];
    for (let b = 0; b < 2000; b++) {
        let s = 0,
            w = 0;
        for (let i = 0; i < n; i++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            const j = Math.floor((seed / 4294967296) * n);
            s += accuracy[j];
            w += wall[j];
        }
        scores.push(s / n);
        times.push(w / n);
    }
    function bounds(a: number[]) {
        a.sort((x, y) => x - y);
        return [a[49], a[1949]];
    }
    return { accuracyDelta95: bounds(scores), wallDeltaUs95: bounds(times) };
}

function evaluate(input: Comparison) {
    fields(input, ["cases", "baseline", "variant"]);
    const { cases, baseline: a, variant: b } = input;
    requireValid(Array.isArray(cases) && cases.length > 0 && cases.length <= 4096);
    const ids = new Set<string>();
    for (const id of cases) {
        requireValid(digest(id) && !ids.has(id));
        ids.add(id);
    }
    for (const arm of [a, b]) {
        fields(arm, ["conditions", "treatment", "seed", "rows"]);
        requireValid(
            digest(arm.conditions) &&
                digest(arm.treatment) &&
                Number.isInteger(arm.seed) &&
                arm.seed >= 0 &&
                arm.seed <= 0xffffffff,
        );
    }
    requireValid(a.conditions === b.conditions && a.seed === b.seed && a.treatment !== b.treatment);
    const first = observations(a.rows, ids),
        second = observations(b.rows, ids);
    const baseline = summarize([...first.values()], ids.size),
        variant = summarize([...second.values()], ids.size);
    const left = [],
        right = [],
        scores = [],
        times = [];
    for (const id of ids) {
        const x = first.get(id),
            y = second.get(id);
        if (!x || !y) continue;
        left.push(x);
        right.push(y);
        scores.push(Number(y.outcome === "success") - Number(x.outcome === "success"));
        times.push(y.wallUs - x.wallUs);
    }
    const n = left.length;
    const old = summarize(left, n),
        next = summarize(right, n);
    return {
        baseline,
        variant,
        paired: {
            n,
            complete: n === ids.size,
            accuracyDelta: n ? (next.success - old.success) / n : null,
            wallDeltaUs: n ? (next.totalWallUs! - old.totalWallUs!) / n : null,
            wallReduction: reduction(old.totalWallUs, next.totalWallUs),
            costPerSuccessReduction: reduction(old.costPerSuccessMicroUsd, next.costPerSuccessMicroUsd),
            ...intervals(scores, times, a.seed),
        },
    };
}

// Offline only. A matching conditions digest is an attestation from the
// harness. No model payloads, identifiers, per-case costs or grants in output.
export function compareContextRuns(input: Comparison) {
    try {
        return evaluate(input);
    } catch {
        throw new Error("INVALID_COMPARISON");
    }
}
