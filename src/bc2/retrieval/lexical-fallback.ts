import type { candidates } from "../memory/episodic.ts";

type Rows = ReturnType<typeof candidates>;

// Only a narrow class of prose can enter the semantic channels with
// punctuation. Keep the actual input unchanged for both local models.
export function isElidedProse(query: string) {
    const words = query.split(" ");
    return (
        words.length >= 3 &&
        words.some((w) => w.includes("'") || w.includes("’")) &&
        words.every((w) => /^(?:(?:l|d|all|dell|nell|un)['’])?\p{L}+$/iu.test(w) && !/[a-z][A-Z]/.test(w))
    );
}

// Exactly one interior insertion, omission or adjacent transposition.
// Exclude substitutions, digits, punctuation, casing changes and short words.
function near(a: string, b: string) {
    if (a === b || a[0] !== b[0] || a.at(-1) !== b.at(-1) || Math.abs(a.length - b.length) > 1) return false;
    if (a.length < b.length) [a, b] = [b, a];
    let i = 1;
    while (a[i] === b[i]) i++;
    if (a.length !== b.length) return a.slice(i + 1) === b.slice(i);
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
}

export function typoCandidates(query: string, lookup: (expression: string) => Rows): Rows {
    const words = query.split(" ");
    if (words.length < 3 || words.length > 8 || !words.every((w) => /^[A-Za-z]{2,32}$/.test(w))) return [];
    const variants: { fts: string; word: string; pattern: RegExp }[] = [];
    for (const [i, word] of words.entries()) {
        if (!/^[a-z]{5,32}$/.test(word)) continue;
        const anchors = words.filter((_, j) => i !== j);
        if (new Set(anchors).size < 2 || anchors.join("").length < 7) continue;
        const phrase = [...words];
        phrase[i] = "([a-z]{5,32})";
        // All interpolated words are fixed-length ASCII literals. The
        // zero-width lookahead also checks overlapping occurrences.
        const pattern = new RegExp(
            String.raw`(?<![\p{L}\p{N}\p{M}_./\\-])(?=(${phrase.join(" ")})(?![\p{L}\p{N}\p{M}_/\\-]|\.\w))`,
            "gu",
        );
        variants.push({ word, pattern, fts: "(" + anchors.map((w) => '"' + w + '"').join(" AND ") + ")" });
    }
    if (!variants.length || variants.length > 3) return [];
    const rows = lookup(variants.map((v) => v.fts).join(" OR "));
    // The limit hides possible alternative corrections in a larger pool.
    if (rows.length >= 50) return [];
    const matches: Rows = [];
    let correction: string | undefined;
    for (const row of rows) {
        let added = false;
        for (const { pattern, word } of variants) {
            for (const match of row.indexed.matchAll(pattern)) {
                if (!near(word, match[2])) continue;
                // Non-terminal chunks can be 4093..4096 bytes long. Never
                // infer a word/path boundary from a potentially clipped edge.
                if (match.index === 0 && row.startByte > 0) continue;
                if (match.index + match[1].length === row.indexed.length && row.endByte - row.startByte >= 4093)
                    continue;
                if (correction && correction !== match[1]) return [];
                correction = match[1];
                if (added) continue;
                const startByte = row.startByte + Buffer.byteLength(row.indexed.slice(0, match.index));
                matches.push({ ...row, approximate: { startByte, endByte: startByte + correction.length } });
                added = true;
            }
        }
    }
    return matches;
}

// Optional last resort for two to six separate keywords. SQL only proposes
// chunks. Verify all the words in one short, uninterrupted span before
// returning offsets into the original UTF-8 bytes.
export function proximityCandidates(query: string, lookup: (expression: string) => Rows): Rows {
    const terms = query.toLowerCase().split(" ");
    if (terms.length < 2 || terms.length > 6 || new Set(terms).size !== terms.length ||
        terms.join("").length < 8 || /[a-z][A-Z]/.test(query) ||
        !terms.every(w => /^\p{Script=Latin}{3,32}$/u.test(w) && /^\p{L}+$/u.test(w))) return [];
    const rows = lookup(terms.map(w => '"' + w + '"').join(" AND "));
    if (rows.length >= 50) return [];
    const hits: Rows = [];
    chunks: for (const row of rows) {
        const { indexed } = row;
        const window: { term: number; start: number }[] = [];
        let previous = 0;
        for (const match of indexed.matchAll(/[\p{L}\p{N}\p{M}]+/gu)) {
            const start = match.index;
            const end = start + match[0].length;
            if (start - previous > 96 || /[^ \t]/.test(indexed.slice(previous, start))) window.length = 0;
            previous = end;
            const term = terms.indexOf(match[0].toLowerCase());
            window.push({ term, start });
            if (window.length > terms.length + 4) window.shift();
            if (term === -1 || window.length < terms.length) continue;
            // Do not infer word boundaries at a possibly clipped chunk edge.
            if ((end === indexed.length && row.endByte - row.startByte >= 4093) ||
                /^(?:[_/\\-]|\.[\p{L}\p{N}_])/u.test(indexed.slice(end, end + 3))) continue;
            let mask = 0;
            for (let i = window.length - 1; i >= 0; i--) {
                const w = window[i];
                if (w.term < 0) continue;
                mask |= 1 << w.term;
                if (mask !== (1 << terms.length) - 1) continue;
                if ((!w.start && row.startByte) || /[_./\\-]/.test(indexed[w.start - 1] ?? "")) continue;
                const bytes = Buffer.byteLength(indexed.slice(w.start, end));
                if (bytes > 96) break;
                const startByte = row.startByte + Buffer.byteLength(indexed.slice(0, w.start));
                hits.push({ ...row, approximate: { startByte, endByte: startByte + bytes } });
                continue chunks;
            }
        }
    }
    return hits;
}
