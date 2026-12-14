import { createHash } from "node:crypto";
import { fail, type Membership } from "../security/scope-isolation.ts";

export interface EmbeddingCache {
    readonly maxBytes: number;
    readonly ttlMs: number;
}
type Encoder = {
    model: { modelId: string; revision: string; preprocess: string; dimension: number };
    encode(texts: string[], signal: AbortSignal): Promise<Float32Array[]>;
};
type Entry = { vector: Float32Array; expires: number };
type Batch = { generation: number; fresh: Map<string, Float32Array> };

// One private handle and pinned grant. Never store text, hit lists, scores,
// source IDs or provider-owned arrays. Byte accounting includes the 64
// ASCII digest bytes, with a second hard cap on JS objects.
export function embeddingCache(config: EmbeddingCache | undefined, scope: Membership, encoder: Encoder | undefined) {
    if (config === undefined) return;
    if (!config || !encoder) fail("SCOPE_DENIED");
    const { maxBytes, ttlMs } = config;
    if (
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 1 ||
        maxBytes > 1048576 ||
        !Number.isSafeInteger(ttlMs) ||
        ttlMs < 1 ||
        ttlMs > 60000
    )
        fail("SCOPE_DENIED");
    const { modelId, revision, preprocess, dimension } = encoder.model;
    const prefix = JSON.stringify([
        "embedding-cache/v1",
        scope.scopeId,
        scope.sessionId,
        scope.principalId,
        scope.version,
        modelId,
        revision,
        preprocess,
        dimension,
    ]);
    const cost = 64 + 4 * dimension;
    const capacity = Math.min(256, Math.floor(maxBytes / cost));
    const entries = new Map<string, Entry>();
    const staged = new WeakMap<AbortSignal, Batch>();
    let generation = 0,
        hits = 0,
        misses = 0,
        evictions = 0,
        expired = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function expire() {
        const now = performance.now();
        for (const [key, value] of entries)
            if (value.expires <= now) {
                entries.delete(key);
                expired++;
            }
    }
    function schedule() {
        if (timer || !entries.size) return;
        let next = Infinity;
        for (const entry of entries.values()) next = Math.min(next, entry.expires);
        timer = setTimeout(
            () => {
                timer = undefined;
                expire();
                schedule();
            },
            Math.max(1, Math.ceil(next - performance.now())),
        );
        timer.unref();
    }
    function clear() {
        generation++;
        entries.clear();
        clearTimeout(timer);
        timer = undefined;
        hits = misses = evictions = expired = 0;
    }
    function status() {
        expire();
        return { entries: entries.size, bytes: entries.size * cost, hits, misses, evictions, expired };
    }
    const encode = encoder.encode.bind(encoder);
    async function lookup(kind: "query" | "chunk", texts: string[], signal: AbortSignal) {
        if (signal.aborted) fail("CANCELLED");
        if (!capacity) return encode(texts, signal);
        // Each call is either one validated query or an ordered, verified
        // chunk list from one source. Only deterministic independent encoders
        // may opt in to reuse and batching of missing inputs.
        if (!texts.length || texts.length > 64 || texts.reduce((n, t) => n + Buffer.byteLength(t), 0) > 65536)
            fail("BUDGET_EXCEEDED");
        expire();
        const current = generation;
        const keys = texts.map((text) =>
            createHash("sha256").update(prefix).update(kind).update(text, "utf8").digest("hex"),
        );
        const missing = new Map<string, string>();
        const found = new Map<string, Float32Array>();
        for (const [i, key] of keys.entries()) {
            const cached = entries.get(key);
            if (cached) {
                hits++;
                entries.delete(key);
                entries.set(key, cached);
                found.set(key, cached.vector);
            } else {
                misses++;
                missing.set(key, texts[i]);
            }
        }
        if (missing.size) {
            const result = await encode([...missing.values()], signal);
            if (signal.aborted) fail("CANCELLED");
            const fresh = new Map<string, Float32Array>();
            let i = 0;
            for (const key of missing.keys()) {
                const vector = result[i++];
                fresh.set(key, vector);
                found.set(key, vector);
            }
            if (current === generation) staged.set(signal, { generation: current, fresh });
        }
        return keys.map((key) => new Float32Array(found.get(key)!));
    }
    // Commit only after the encompassing operation passes its final
    // authorization and source revision checks. No timers for empty caches.
    function publish(signal: AbortSignal) {
        const batch = staged.get(signal);
        if (!batch || batch.generation !== generation || signal.aborted) return;
        staged.delete(signal);
        expire();
        const expires = performance.now() + ttlMs;
        for (const [key, vector] of batch.fresh) {
            entries.delete(key);
            if (entries.size >= capacity) {
                entries.delete(entries.keys().next().value!);
                evictions++;
            }
            entries.set(key, { vector, expires });
        }
        schedule();
    }
    return { lookup, publish, clear, status, discard: (signal: AbortSignal) => staged.delete(signal) };
}
