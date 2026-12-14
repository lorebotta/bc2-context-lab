import { fail } from "../security/scope-isolation.js";
// Per-handle capacity is shared by the encoder and reranker. The deadline
// bounds consumer wait, while an unresponsive provider still holds a slot.
export function inferencePool() {
    let running = 0;
    return async function invoke<T>(signal: AbortSignal, call: (active: AbortSignal) => Promise<T>): Promise<T> {
        if (running >= 2) fail("INDEX_DEGRADED");
        if (signal.aborted) fail("CANCELLED");
        const controller = new AbortController();
        const cancel = () => controller.abort();
        const stop = new Promise<never>((_, reject) =>
            controller.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }),
        );
        const timer = setTimeout(cancel, 500);
        signal.addEventListener("abort", cancel, { once: true });
        try {
            const start = performance.now();
            running++;
            const promise = new Promise<T>((resolve) => resolve(call(controller.signal)));
            const release = () => {
                running--;
            };
            promise.then(release, release);
            const result = await Promise.race([promise, stop]);
            if (performance.now() - start >= 500) fail("INDEX_DEGRADED");
            return result;
        } catch {
            fail("INDEX_DEGRADED");
        } finally {
            signal.removeEventListener("abort", cancel);
            clearTimeout(timer);
        }
    };
}
