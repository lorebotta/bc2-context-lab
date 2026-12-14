import type { inferencePool } from "./inference-pool.ts";
import { fail, opaque, type Membership } from "../security/scope-isolation.ts";
export interface LocalReranker {
    readonly modelId: string;
    readonly revision: string;
    readonly minScore: number;
    score(query: string, texts: readonly string[], signal: AbortSignal, scope: Membership): Promise<readonly number[]>;
}

export function localReranker(
    config: LocalReranker | undefined,
    scope: Membership,
    invoke: ReturnType<typeof inferencePool>,
) {
    if (!config) return undefined;
    const { modelId, revision, minScore } = config;
    if (!opaque(modelId) || !opaque(revision) || !Number.isFinite(minScore) || typeof config.score !== "function")
        fail("SCOPE_DENIED");
    const score = config.score.bind(config);
    return async function rank(query: string, texts: string[], signal: AbortSignal, distinct = false) {
        if (texts.length > 30 || !texts.length || texts.some((text) => Buffer.byteLength(text) > 4096))
            fail("BUDGET_EXCEEDED");
        // Different events can expose the same snippet. Reuse its score
        // while keeping the original tie order and the full source groups.
        const inputs = distinct ? [...new Set(texts)] : texts;
        const scores = await invoke(signal, (active) => score(query, Object.freeze(inputs), active, scope));
        if (!Array.isArray(scores) || scores.length !== inputs.length) fail("INDEX_DEGRADED");
        const positions = distinct ? new Map(inputs.map((text, i) => [text, i])) : undefined;
        // The provider can supply scores only. Positions are local and cannot
        // introduce a reference or widen the authorized candidate set.
        return texts
            .map((text, index) => {
                const value = scores[positions?.get(text) ?? index];
                if (!Number.isFinite(value)) fail("INDEX_DEGRADED");
                return { index, value, exact: Number(text.includes(query)) };
            })
            .filter((row) => row.value >= minScore)
            .sort((a, b) => b.exact - a.exact || b.value - a.value || a.index - b.index)
            .map((row) => row.index);
    };
}
