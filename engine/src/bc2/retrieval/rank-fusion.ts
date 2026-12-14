// Column order and initial priors from docs/bc2/09. Missing channels
// contribute zero. Only callers holding a single authorized snapshot
// may supply rankings. This module has no storage or permission APIs.
const channels = ["bm25", "semantic", "graph", "temporal", "ast", "exact"] as const;
const priors = {
    code: [30, 15, 20, 5, 20, 10],
    concept: [20, 45, 15, 5, 5, 10],
    decision: [20, 20, 20, 30, 0, 10],
    general: [30, 30, 10, 10, 10, 10],
} as const;
type Intent = keyof typeof priors;
type Rankings = Partial<Record<(typeof channels)[number], readonly string[]>>;
export function queryIntent(query: string): Intent {
    if (/\b(?:as of|decision[ei]?|decided|scelt[ae]|quando|when|storico|historical)\b/i.test(query)) return "decision";
    if (/::|[_.(){}\[\]\\/]|[a-z][A-Z]|\b(?:class|function|symbol|import|interface)\b/.test(query)) return "code";
    if (/\b(?:how|why|explain|come|spiega)\b|perché|如何|为什么/iu.test(query)) return "concept";
    return "general";
}
const cap = 50;
const pool = 100;
// A common denominator keeps mathematical ties independent of the order
// of floating-point additions. Only convert for reporting the score.
const divisors = Array.from({ length: cap }, (_, i) => BigInt(61 + i));
const unit = divisors.reduce((v, d) => v * d, 1n);
const ranks = divisors.map((d) => unit / d);

export function fuseRanks(intent: Intent, lists: Rankings) {
    const weights = priors[intent];
    const inputs = channels.map((channel, i) => (weights[i] ? [...new Set(lists[channel]?.slice(0, cap))] : []));
    const sums = new Map<string, bigint>();
    // Admit round-robin by rank. Once full, later hits can still add
    // evidence to an admitted id. No additional id can enter the pool.
    for (let i = 0; i < cap; i++) {
        for (const [j, list] of inputs.entries()) {
            const ref = list[i];
            if (!ref) continue;
            const old = sums.get(ref);
            if (old === undefined && sums.size >= pool) continue;
            sums.set(ref, (old ?? 0n) + BigInt(weights[j]) * ranks[i]);
        }
    }
    return [...sums]
        .sort(([a, x], [b, y]) => (x !== y ? (x > y ? -1 : 1) : a < b ? -1 : a > b ? 1 : 0))
        .map(([ref, value]) => ({ ref, score: Number(value) / Number(unit * 100n) }));
}
