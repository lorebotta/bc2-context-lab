import type { Readable, Writable } from "node:stream";
import { fail } from "../security/scope-isolation.js";

export const maxRequestBytes = 16384;

// A dedicated stream pair owned by one trusted host. Keep binary fragments
// until the entire line arrives so a split Unicode scalar is decoded once.
export async function exchange(
    input: Readable,
    output: Writable,
    signal: AbortSignal,
    dispatch: (frame: Uint8Array) => Promise<string | undefined | (() => string | undefined)>,
    check: () => void,
) {
    const pending = new Set<Promise<void>>();
    // Reserve room for a possible CR plus an overflow sentinel.
    // Truncating at CR must never turn an oversized line into a request.
    const buffer = Buffer.alloc(maxRequestBytes + 2);
    let used = 0,
        seen = 0,
        failed = false;
    const abort = () => {
        input.destroy();
    };
    function lost() {
        failed = true;
        abort();
    }
    async function send(frame: Uint8Array) {
        const reply = await dispatch(frame);
        if (signal.aborted || failed || reply === undefined) return;
        check();
        if (output.destroyed || output.writableEnded) throw Error();
        // Finalize tool results synchronously at the writable boundary.
        const result = typeof reply === "function" ? reply() : reply;
        if (result === undefined || signal.aborted || failed) return;
        // The outstanding set also counts writes blocked by the reader.
        await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error()), 5000);
            try {
                output.write(result + "\n", (err) => {
                    clearTimeout(timeout);
                    if (err) reject(new Error());
                    else resolve();
                });
            } catch {
                clearTimeout(timeout);
                reject(new Error());
            }
        });
    }
    function submit(frame: Uint8Array) {
        const job = send(frame).catch(lost);
        pending.add(job);
        void job.then(() => pending.delete(job));
    }
    output.on("error", lost);
    output.on("close", lost);
    signal.addEventListener("abort", abort, { once: true });
    try {
        for await (const chunk of input) {
            if (!(chunk instanceof Uint8Array)) throw Error();
            seen += chunk.byteLength;
            if (seen > 64 * 1024 * 1024) throw Error();
            for (const byte of chunk) {
                if (signal.aborted || failed) break;
                if (byte !== 10) {
                    if (used < buffer.length) buffer[used++] = byte;
                    continue;
                }
                if (used > 0 && buffer[used - 1] === 13) used--;
                if (used !== 0) {
                    submit(Buffer.from(buffer.subarray(0, used)));
                    if (pending.size >= 8) await Promise.race(pending);
                }
                used = 0;
            }
        }
        // Never execute a partial last line.
        if (used && !signal.aborted) failed = true;
    } catch {
        if (!signal.aborted) failed = true;
    } finally {
        await Promise.all(pending);
        output.off("error", lost);
        output.off("close", lost);
        signal.removeEventListener("abort", abort);
        buffer.fill(0);
    }
    if (failed) fail("INDEX_DEGRADED");
}
