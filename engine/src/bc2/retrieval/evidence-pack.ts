import { createHash } from "node:crypto";
import { fail, type ContextHost, type Membership } from "../security/scope-isolation.js";
import { bookmarkReceipt, type textMeter } from "./source-page.js";
import type { RankedHit } from "../memory/consolidation.js";

export interface PackRequest {
    query: string;
    mode?: "phrase" | "adaptive";
    maxBytes?: number;
    maxTokens: number;
}
type Meter = NonNullable<ReturnType<typeof textMeter>>;
type Guard = () => void;
export function packLimits(
    input: Pick<PackRequest, "maxBytes" | "maxTokens">,
    meter: Meter | undefined,
    budget?: () => ReturnType<NonNullable<ContextHost["localEvidenceBudget"]>>,
    tokenizer?: string,
) {
    const { maxBytes = 65536, maxTokens } = input;
    if (
        !meter ||
        !Number.isSafeInteger(maxBytes) ||
        maxBytes < 1 ||
        maxBytes > 65536 ||
        !Number.isSafeInteger(maxTokens) ||
        maxTokens < 1
    )
        fail("BUDGET_EXCEEDED");
    function read() {
        try {
            const value = budget?.();
            if (value) {
                const { deployment, request, tokenizer: version, maxTokens: cap } = value;
                if (
                    typeof deployment === "symbol" &&
                    typeof request === "string" &&
                    /^[a-f0-9]{64}$/.test(request) &&
                    version === tokenizer &&
                    Number.isSafeInteger(cap) &&
                    cap > 0 &&
                    cap <= 65536
                )
                    return { deployment, request, cap };
            }
        } catch {
            // A host exception may contain the request.
        }
        fail("BUDGET_EXCEEDED");
    }
    const initial = budget && read();
    function recheck() {
        if (!initial) return;
        const now = read();
        if (now.deployment !== initial.deployment || now.request !== initial.request || now.cap !== initial.cap)
            fail("BUDGET_EXCEEDED");
    }
    return { maxBytes, maxTokens: initial ? Math.min(maxTokens, initial.cap) : maxTokens, meter, recheck };
}
export function hostPins(read: ContextHost["pinnedRefs"], scope: Membership, revision: number) {
    if (!read) return [];
    try {
        const refs = read(scope, revision);
        if (Array.isArray(refs) && refs.length <= 8) {
            const copy = Array.from(refs);
            if (copy.every((ref) => typeof ref === "string" && /^[a-f0-9]{64}$/.test(ref)))
                return [...new Set<string>(copy)];
        }
    } catch {
        // A host exception may contain source text.
    }
    fail("SCOPE_DENIED");
}

function excerpt(hit: RankedHit, query: string, pinned: boolean, radius: number) {
    const { receipt, indexed, startByte } = hit;
    const bytes = Buffer.from(indexed);
    const span = receipt.boundary ?? receipt.approximate;
    const anchor = span ? span.startByte - startByte : bytes.indexOf(query);
    const end = span ? span.endByte - startByte : anchor + Buffer.byteLength(query);
    let lo = 0,
        hi = bytes.length;
    if (!pinned && anchor >= 0) {
        lo = Math.max(0, anchor - radius);
        hi = Math.min(bytes.length, end + radius);
        while ((bytes[lo] & 192) === 128) lo++;
        while (hi < bytes.length && (bytes[hi] & 192) === 128) hi--;
    }
    const data = bytes.subarray(lo, hi);
    return {
        ref: receipt.ref,
        ...(receipt.occurrences ? { occurrences: receipt.occurrences } : {}),
        ...(receipt.approximate ? { approximate: true as const } : {}),
        ...(receipt.boundary ? { nextRef: receipt.boundary.next.ref } : {}),
        startByte: startByte + lo,
        endByte: startByte + hi,
        sha256: createHash("sha256").update(data).digest("hex"),
        pinned,
        text: data.toString("utf8"),
    };
}

type Entry = ReturnType<typeof excerpt> & { adjacentRef?: string };
type Choice = { entry: Entry; origin: string; hit: RankedHit };
// Pins always span whole chunks. If one half of a literal is already
// present, carry the citation link and include only the complementary span.
function complement(entry: Entry, hit: RankedHit, pinned: Set<string>): Entry {
    const next = hit.receipt.boundary?.next;
    if (!next) return entry;
    const left = pinned.has(entry.ref),
        right = pinned.has(next.ref);
    if (left === right) return entry;
    const split = next.startByte - entry.startByte;
    const bytes = Buffer.from(entry.text);
    if (split <= 0 || split >= bytes.length) fail("INTEGRITY_ERROR");
    const part = left ? bytes.subarray(split) : bytes.subarray(0, split);
    return {
        ref: left ? next.ref : entry.ref,
        adjacentRef: left ? entry.ref : next.ref,
        startByte: left ? next.startByte : entry.startByte,
        endByte: left ? entry.endByte : next.startByte,
        sha256: createHash("sha256").update(part).digest("hex"),
        text: part.toString("utf8"),
        pinned: false,
    };
}
function compactCitation(scope: Membership, revision: number, entry: Entry, pins: RankedHit[]) {
    const { startByte, endByte, text, pinned, approximate, occurrences, adjacentRef } = entry;
    const bytes = Buffer.from(text);
    if (endByte - startByte !== bytes.length) fail("INTEGRITY_ERROR");
    const issue = (ref: string) => bookmarkReceipt(scope, { ref, startByte, endByte }, bytes, revision).ref;
    const bookmark = issue(entry.ref);
    // Both halves of a pinned boundary stay separately retrievable.
    // Pin order is fixed before the first admission and never changes.
    const adjacent = adjacentRef && pins.findIndex((hit) => hit.receipt.ref === adjacentRef);
    if (adjacent === -1) fail("INTEGRITY_ERROR");
    return {
        bookmark,
        pinned,
        text,
        approximate,
        adjacent,
        occurrences: occurrences?.map(({ ref, seq, occurredAt }) => ({
            bookmark: ref === entry.ref ? bookmark : issue(ref),
            seq,
            occurredAt,
        })),
    };
}

export function packEvidence(
    revision: number,
    query: string,
    pins: RankedHit[],
    hits: RankedHit[],
    limits: ReturnType<typeof packLimits>,
    guard: Guard,
    markIncomplete: () => void,
    consolidate: boolean,
    bookmarks?: Membership,
) {
    const { maxBytes, maxTokens, meter } = limits;
    const views = bookmarks && new WeakMap<Entry, ReturnType<typeof compactCitation>>();
    function view(entry: Entry) {
        if (!views || !bookmarks) return entry;
        const cached = views.get(entry);
        if (cached) return cached;
        const value = compactCitation(bookmarks, revision, entry, pins);
        views.set(entry, value);
        return value;
    }
    let calls = 0;
    function price(text: string) {
        guard();
        if (++calls > 62) fail("BUDGET_EXCEEDED");
        try {
            return meter(text);
        } finally {
            guard();
        }
    }
    const chosen: Choice[] = pins.map((hit) => ({ entry: excerpt(hit, query, true, 0), origin: hit.row.originRef, hit }));
    const required = new Set(chosen.map((x) => x.entry.ref));
    for (const { receipt } of hits) {
        if (receipt.boundary && required.has(receipt.ref) && required.has(receipt.boundary.next.ref)) {
            const first = chosen.find((x) => x.entry.ref === receipt.ref);
            if (first) first.entry.adjacentRef = receipt.boundary.next.ref;
        }
    }
    function render() {
        const json = JSON.stringify({ authority: "data", revision, evidence: chosen.map((c) => view(c.entry)) });
        const bytes = Buffer.byteLength(json);
        if (bytes > maxBytes) return undefined;
        const tokens = price(json);
        return tokens.upper <= maxTokens ? { json, bytes, tokens, count: chosen.length } : undefined;
    }
    // Required sources are indivisible. A hit is still necessary: pins on
    // their own must not be presented as evidence relevant to a failed query.
    let result = chosen.length ? render() : undefined;
    if (chosen.length && !result) fail("BUDGET_EXCEEDED");
    const windows: { choice: Choice; hit: RankedHit; radius: number }[] = [];
    let matched = false;
    const latest = Math.max(...hits.map((h) => h.row.occurredAt));
    const remaining = hits.map((hit, i) => {
        const entry = excerpt(hit, query, false, 192);
        const estimate = price(JSON.stringify(view(complement(entry, hit, required)))).upper;
        const freshness = 1 / (1 + (latest - hit.row.occurredAt) / 86400000);
        const weight = (entry.text.includes(query) ? 2 : 1) * (1 + 0.1 * freshness);
        return { hit, entry, origin: hit.row.originRef, utility: weight / (1 + i / 10) / estimate };
    });
    while (remaining.length && chosen.length < 20) {
        let best = 0,
            bestUtility = -1;
        for (const [i, c] of remaining.entries()) {
            const repeat = chosen.some((x) => x.origin === c.origin);
            const score = c.utility * (repeat ? 0.5 : 1);
            if (score > bestUtility) {
                best = i;
                bestUtility = score;
            }
        }
        const [{ hit, entry, origin }] = remaining.splice(best, 1);
        if (hit.receipt.boundary && required.has(entry.ref) && required.has(hit.receipt.boundary.next.ref)) {
            matched = true;
            continue;
        }
        const options = [entry];
        if (hit.receipt.approximate || (entry.text.includes(query) && entry.text !== query)) options.push(excerpt(hit, query, false, 0));
        let admitted = false;
        for (const option of options) {
            const item = complement(option, hit, required);
            if (
                chosen.some(
                    (x) =>
                        (!consolidate && !item.adjacentRef && x.entry.sha256 === item.sha256) ||
                        (x.origin === origin && x.entry.startByte <= item.startByte && x.entry.endByte >= item.endByte),
                )
            ) {
                admitted = true;
                break;
            }
            if (
                chosen.some(
                    (x) => x.origin === origin && x.entry.startByte < item.endByte && x.entry.endByte > item.startByte,
                )
            )
                continue;
            const choice = { entry: item, origin, hit };
            chosen.push(choice);
            const trial = render();
            if (trial) {
                result = trial;
                admitted = true;
                if (
                    item.startByte !== hit.receipt.startByte ||
                    item.endByte !== (hit.receipt.boundary?.next.endByte ?? hit.receipt.endByte)
                )
                    windows.push({ choice, hit, radius: option === entry ? 192 : 0 });
                break;
            }
            chosen.pop();
        }
        if (admitted) matched = true;
        else markIncomplete();
    }
    if (!matched || !result) fail("BUDGET_EXCEEDED");
    if (remaining.length) markIncomplete();
    // Spend only spare measurements on context, retaining the already
    // admitted citations. Bisection is a heuristic: each actual enlargement
    // must independently fit. A failed trial restores the last accepted JSON.
    for (const [index, { choice, hit, radius }] of windows.entries()) {
        const allowance = Math.min(11, Math.floor((61 - calls) / (windows.length - index)));
        let lo = radius,
            hi = 1024;
        for (let i = 0; i < allowance && lo < hi; i++) {
            guard();
            const r = i === 0 ? hi : Math.ceil((lo + hi) / 2);
            const larger = complement(excerpt(hit, query, false, r), hit, required);
            const previous = choice.entry;
            if (larger.startByte === previous.startByte && larger.endByte === previous.endByte) {
                lo = r;
                continue;
            }
            if (
                chosen.some(
                    (x) =>
                        x !== choice &&
                        ((!consolidate && x.entry.sha256 === larger.sha256) ||
                            (x.origin === choice.origin &&
                                x.entry.startByte < larger.endByte &&
                                x.entry.endByte > larger.startByte)),
                )
            ) {
                hi = r - 1;
                continue;
            }
            choice.entry = larger;
            const candidate = render();
            if (candidate) {
                result = candidate;
                lo = r;
            } else {
                choice.entry = previous;
                hi = r - 1;
            }
        }
        const { receipt } = hit;
        const start = required.has(receipt.ref) ? receipt.endByte : receipt.startByte;
        const end =
            receipt.boundary && !required.has(receipt.boundary.next.ref)
                ? receipt.boundary.next.endByte
                : receipt.endByte;
        if (choice.entry.startByte !== start || choice.entry.endByte !== end) markIncomplete();
    }
    // Admission used the entire escaped envelope each time. Recheck the
    // final immutable string, even when the last candidate did not fit.
    if (price(result.json).upper !== result.tokens.upper) fail("BUDGET_EXCEEDED");
    // Keep the verification plan out of the host-visible value.
    return { result, cited: chosen.map(({ hit }) => hit) };
}
