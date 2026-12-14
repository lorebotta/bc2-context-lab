import { createHash } from "node:crypto";
import { toUSVString } from "node:util";

interface CounterOptions {
    readonly artifact: string;
    readonly sha256: string;
    readonly revision: string;
    /** Return the complete text presented to this tokenizer, including
     * delimiters. Reject unsupported fields, media and implicit specials. */
    readonly render: (body: string) => string | null;
}

const object = (o: unknown): o is Record<string, unknown> => !!o && typeof o === "object" && !Array.isArray(o);
function knownFields(value: Record<string, unknown>, fields: string[]) {
    return Object.keys(value).every((key) => fields.includes(key));
}
function invalid(): never {
    throw new Error("PROVIDER_LIMIT");
}

// ByteLevel maps graphic bytes to themselves and assigns all remaining
// bytes successive codepoints beginning at U+0100, in byte order.
function compile(artifact: string) {
    const spec: unknown = JSON.parse(artifact);
    if (
        !object(spec) ||
        !knownFields(spec, [
            "version",
            "truncation",
            "padding",
            "added_tokens",
            "normalizer",
            "pre_tokenizer",
            "post_processor",
            "decoder",
            "model",
        ]) ||
        spec.version !== "1.0" ||
        spec.normalizer !== null ||
        spec.truncation !== null ||
        spec.padding !== null ||
        spec.post_processor !== null ||
        !Array.isArray(spec.added_tokens) ||
        spec.added_tokens.length
    )
        invalid();
    const pre = spec.pre_tokenizer;
    const model = spec.model;
    if (
        !object(pre) ||
        !knownFields(pre, ["type", "add_prefix_space", "use_regex", "trim_offsets"]) ||
        typeof pre.trim_offsets !== "boolean" ||
        pre.type !== "ByteLevel" ||
        pre.use_regex !== false ||
        pre.add_prefix_space !== false ||
        !object(model) ||
        !knownFields(model, [
            "type",
            "dropout",
            "unk_token",
            "continuing_subword_prefix",
            "end_of_word_suffix",
            "fuse_unk",
            "byte_fallback",
            "ignore_merges",
            "vocab",
            "merges",
        ]) ||
        model.type !== "BPE" ||
        model.dropout !== null ||
        model.unk_token !== null ||
        model.continuing_subword_prefix !== null ||
        model.end_of_word_suffix !== null ||
        model.fuse_unk !== false ||
        model.byte_fallback !== false ||
        model.ignore_merges !== false ||
        !object(model.vocab) ||
        !Array.isArray(model.merges) ||
        model.merges.length > 262144
    )
        invalid();
    const { vocab, merges } = model;
    const size = merges.length + 256;
    if (Object.keys(vocab).length !== size) invalid();
    const defined = new Set<number>();
    function id(piece: string) {
        const index = vocab[piece];
        if (
            !Object.hasOwn(vocab, piece) ||
            typeof index !== "number" ||
            !Number.isInteger(index) ||
            index < 0 ||
            index >= size
        )
            invalid();
        return index;
    }
    function define(piece: string) {
        const index = id(piece);
        if (defined.has(index)) invalid();
        defined.add(index);
        return index;
    }
    let control = 256;
    const alphabet = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        const literal = (i >= 33 && i <= 126) || (i >= 161 && i <= 172) || i >= 174;
        alphabet[i] = define(String.fromCharCode(literal ? i : control++));
    }
    const pairs = new Map<number, number>();
    const overlaps = new Uint8Array(merges.length);
    const outputs = new Uint32Array(merges.length);
    for (const [rank, pair] of merges.entries()) {
        if (!Array.isArray(pair) || pair.length !== 2) invalid();
        const [left, right] = pair;
        if (typeof left !== "string" || typeof right !== "string" || left.length + right.length > 1024) invalid();
        const a = id(left),
            b = id(right);
        if (!defined.has(a) || !defined.has(b)) invalid();
        if (a === b) overlaps[rank] = 1;
        outputs[rank] = define(left + right);
        pairs.set(a * size + b, rank);
    }
    return { alphabet, size, pairs, outputs, overlaps };
}

// A merged symbol can only participate in a later rule (checked by
// compile). At most n-1 initial offers and two per successful merge,
// with zero reserved as the end of each rank's list. Storage is bounded
// by 36 bytes per input byte plus four bytes per rule.
function measure(bytes: Buffer, { alphabet, size, pairs, outputs, overlaps }: ReturnType<typeof compile>) {
    const n = bytes.length;
    if (n === 1 || pairs.size === 0) return n;
    const ids = new Uint32Array(n),
        next = new Uint32Array(n),
        prev = new Uint32Array(n);
    const heads = new Uint32Array(outputs.length);
    const positions = new Uint32Array(3 * n),
        links = new Uint32Array(3 * n);
    const rankAt = (i: number) => pairs.get(ids[i] * size + ids[next[i]]);
    let first = outputs.length,
        last = 0,
        used = 0;
    function offer(i: number) {
        if (i >= n || next[i] >= n) return;
        const rank = rankAt(i);
        if (rank === undefined) return;
        first = Math.min(first, rank);
        last = Math.max(last, rank);
        positions[++used] = i;
        links[used] = heads[rank];
        heads[rank] = used;
    }
    for (let i = 0; i < n; i++) {
        ids[i] = alphabet[bytes[i]];
        next[i] = i + 1;
        prev[i] = i === 0 ? n : i - 1;
        if (i > 0) offer(i - 1);
    }
    let count = n;
    for (let rank = first; rank <= last; rank++) {
        for (let ref = heads[rank]; ref !== 0; ref = links[ref]) {
            let i = positions[ref];
            if (next[i] >= n || rankAt(i) !== rank) continue;
            // Unequal pairs are disjoint. For equal symbols take the
            // entire live run left-to-right, regardless of insertion order.
            const symbol = ids[i];
            if (overlaps[rank]) while (prev[i] < n && ids[prev[i]] === symbol) i = prev[i];
            do {
                const j = next[i];
                ids[i] = outputs[rank];
                next[i] = next[j];
                next[j] = n;
                if (next[i] < n) prev[next[i]] = i;
                count--;
                offer(prev[i]);
                offer(i);
                i = next[i];
            } while (overlaps[rank] && i < n && next[i] < n && ids[i] === symbol && ids[next[i]] === symbol);
        }
    }
    return count;
}

/** Opt-in text-only counter for a pinned, unnormalized ByteLevel BPE
 * tokenizer.json. No artifact discovery, regex execution or network I/O. */
export function createByteBpeCounter({ artifact, sha256, revision, render }: CounterOptions) {
    if (
        typeof revision !== "string" ||
        !revision.trim() ||
        typeof render !== "function" ||
        typeof artifact !== "string" ||
        Buffer.byteLength(artifact) > 16 * 1024 ** 2 ||
        toUSVString(artifact) !== artifact ||
        createHash("sha256").update(artifact).digest("hex") !== sha256
    )
        invalid();
    let vocabulary: ReturnType<typeof compile>;
    try {
        vocabulary = compile(artifact);
    } catch {
        invalid();
    }
    function count(body: string) {
        try {
            if (typeof body !== "string" || Buffer.byteLength(body) > 32 * 1024 ** 2) return null;
            const text = render(body);
            if (typeof text !== "string" || !text || Buffer.byteLength(text) > 1024 ** 2 || toUSVString(text) !== text)
                return null;
            const upper = measure(Buffer.from(text), vocabulary);
            return { upper, textEstimate: upper, textOnly: true as const, revision };
        } catch {
            return null;
        }
    }
    return count;
}
