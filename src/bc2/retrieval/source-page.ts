import { createHash } from "node:crypto";
import type { SqliteDatabase } from "../../storage/driver.ts";
import { sourceChunks, verifySpan, type verified } from "../memory/episodic.ts";
import { fail, opaque, type ContextHost, type Membership } from "../security/scope-isolation.ts";

export interface PageRequest {
    ref: string;
    revision?: number;
    cursor?: number;
    maxBytes?: number;
    maxTokens?: number;
}

export function textMeter(config: ContextHost["localTokenizer"]) {
    if (config === undefined) return undefined;
    if (!config || !opaque(config.revision) || typeof config.count !== "function") fail("SCOPE_DENIED");
    const revision = config.revision;
    const count = config.count.bind(config);
    return (text: string) => {
        try {
            const value = count(text);
            if (value && value.revision === revision) {
                const { upper } = value;
                if (Number.isSafeInteger(upper) && upper > 0) return { revision, upper };
            }
        } catch {
            // A tokenizer exception may include the supplied text.
        }
        fail("BUDGET_EXCEEDED");
    };
}

export function pageRequest(input: PageRequest, rev: number, meter: ReturnType<typeof textMeter>) {
    const { ref, revision, cursor, maxBytes = 4096, maxTokens } = input;
    if (typeof ref !== "string" || !/^[a-f0-9]{64}$/.test(ref)) fail("SCOPE_DENIED");
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) fail("SCOPE_DENIED");
    if (cursor !== undefined && (revision === undefined || !Number.isSafeInteger(cursor) || cursor < 0))
        fail("SCOPE_DENIED");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 4096) fail("BUDGET_EXCEEDED");
    if (maxTokens !== undefined && (!meter || !Number.isSafeInteger(maxTokens) || maxTokens < 1))
        fail("BUDGET_EXCEEDED");
    if (revision !== undefined && revision !== rev) fail("STALE_REVISION");
    return { ref, cursor, maxBytes, maxTokens };
}

// Start and end are absolute byte offsets in the verified event. Never infer
// the price of a prefix from a longer one: BPE merges need not be monotone.
export function readPage(
    request: ReturnType<typeof pageRequest>,
    bytes: Uint8Array,
    base: number,
    meter: ReturnType<typeof textMeter>,
    guard: () => void,
) {
    const { cursor, maxBytes, maxTokens } = request;
    const start = (cursor ?? base) - base;
    if (start < 0 || start >= bytes.length || (bytes[start] & 192) === 128) fail("SCOPE_DENIED");
    let end = Math.min(start + maxBytes, bytes.length);
    let first = start + 1;
    while (first < bytes.length && (bytes[first] & 192) === 128) first++;
    if (end < first) fail("BUDGET_EXCEEDED");
    // Up to 4096 bytes: at most 13 measured prefixes, including one scalar.
    for (let i = 0; i < 13; i++) {
        while (end < bytes.length && (bytes[end] & 192) === 128) end--;
        // Buffer.slice can expose the whole underlying source via .buffer.
        const page = Uint8Array.from(bytes.subarray(start, end));
        let tokens;
        if (maxTokens !== undefined) {
            if (!meter) fail("BUDGET_EXCEEDED");
            guard();
            try {
                tokens = meter(Buffer.from(page).toString("utf8"));
            } finally {
                guard();
            }
            if (tokens.upper > maxTokens) {
                if (end === first) fail("BUDGET_EXCEEDED");
                end = Math.max(first, start + Math.floor((end - start) / 2));
                continue;
            }
        }
        const range = {
            startByte: base + start,
            endByte: base + end,
            sha256: createHash("sha256").update(page).digest("hex"),
        };
        return { bytes: page, range, nextByte: end === bytes.length ? null : base + end, tokens };
    }
    fail("BUDGET_EXCEEDED");
}

export interface BookmarkRequest {
    ref: string;
    revision: number;
    startByte: number;
    endByte: number;
}
type Selection = Omit<BookmarkRequest, "revision">;

export function selection(input: BookmarkRequest, rev: number): Selection {
    const { ref, revision, startByte, endByte } = input;
    if (
        typeof ref !== "string" ||
        !/^[a-f0-9]{64}$/.test(ref) ||
        !Number.isSafeInteger(revision) ||
        revision < 1 ||
        !Number.isSafeInteger(startByte) ||
        !Number.isSafeInteger(endByte) ||
        startByte < 0 ||
        endByte <= startByte ||
        endByte > 65536
    )
        fail("SCOPE_DENIED");
    if (revision !== rev) fail("STALE_REVISION");
    return { ref, startByte, endByte };
}

// The handle names an immutable range. It grants no access. Keep the
// canonical chunk id, two uint16 offsets (last byte inclusive), and a
// checksum over the range and its membership. No path or source text.
export function decodeBookmark(ref: string): Selection {
    if (typeof ref !== "string" || !/^b1\.[A-Za-z0-9_-]{91}$/.test(ref)) fail("SCOPE_DENIED");
    const raw = Buffer.from(ref.slice(3), "base64url");
    if (raw.toString("base64url") !== ref.slice(3)) fail("SCOPE_DENIED");
    const startByte = raw.readUInt16BE(32),
        endByte = raw.readUInt16BE(34) + 1;
    if (startByte >= endByte) fail("SCOPE_DENIED");
    return { ref: raw.toString("hex", 0, 32), startByte, endByte };
}

export function bookmarkReceipt(scope: Membership, selected: Selection, bytes: Uint8Array, revision: number) {
    const { ref, startByte, endByte } = selected;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const raw = Buffer.alloc(68);
    raw.write(ref, 0, 32, "hex");
    raw.writeUInt16BE(startByte, 32);
    raw.writeUInt16BE(endByte - 1, 34);
    createHash("sha256")
        .update(
            JSON.stringify([
                "bc2-bookmark-v1",
                scope.scopeId,
                scope.sessionId,
                scope.principalId,
                scope.version,
                ref,
                startByte,
                endByte,
                sha256,
            ]),
        )
        .digest()
        .copy(raw, 36);
    return { ref: "b1." + raw.toString("base64url"), startByte, endByte, sha256, revision };
}

// A host annotation covers the entire original, including every chunk
// beyond the first page. Only the resulting scoped bookmark leaves here.
export function eventReader(
    db: SqliteDatabase,
    scope: Membership,
    rev: number,
    fetch: (origin: string) => Promise<ReturnType<typeof verified>>,
    current: () => void,
) {
    return async function read(origin: string, hash: string) {
        const event = await fetch(origin);
        current();
        if (event.sha256 !== hash) fail("INTEGRITY_ERROR");
        const rows = sourceChunks(db, scope, origin);
        const selection = { ref: rows[0].ref, startByte: 0, endByte: event.bytes.length };
        verifySpan(scope, event, rows, selection);
        return { event, support: bookmarkReceipt(scope, selection, event.bytes, rev) };
    };
}
