import { safeForContext } from "../security/memory-policy.js";
import { fail } from "../security/scope-isolation.js";

function terms(text: string) {
    return new Set(
        text
            .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
            .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
            .toLowerCase()
            .match(/[\p{L}\p{N}]+/gu),
    );
}

type Candidate = { ref: string; exact: boolean; matched: number; inName: number };
function compare(a: Candidate, b: Candidate) {
    return (
        Number(b.exact) - Number(a.exact) ||
        b.matched - a.matched ||
        b.inName - a.inName ||
        (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0)
    );
}

// A filename can corroborate an identifier but cannot admit a candidate
// alone. No source body, directory name, comment or caller is searched.
export function symbolRefs(
    input: { query: string },
    refs: ReadonlyMap<string, { file: string; span: { name: string } }>,
    guard: () => void,
) {
    if (!input || Object.keys(input).length !== 1 || !Object.hasOwn(input, "query")) fail("SCOPE_DENIED");
    const { query } = input;
    if (typeof query !== "string") fail("SCOPE_DENIED");
    if (query.length > 512) fail("BUDGET_EXCEEDED");
    if (/[\p{Cs}\0]/u.test(query) || !safeForContext(query)) fail("SCOPE_DENIED");
    const wanted = terms(query);
    const exactOnly = wanted.size < 2 || /[^\p{L}\p{N}\s]/u.test(query);
    const best: Candidate[] = [];
    const filenames = new Map<string, Set<string>>();
    let i = 0;
    for (const [ref, { file, span }] of refs) {
        if (i++ % 32 === 0) guard();
        const exact = span.name === query;
        if (!exact && exactOnly) continue;
        let matched = 0,
            inName = 0;
        if (!exact) {
            const name = terms(span.name);
            let base = filenames.get(file);
            if (!base) {
                base = terms(file.slice(file.lastIndexOf("/") + 1, file.lastIndexOf(".")));
                filenames.set(file, base);
            }
            for (const word of wanted) {
                if (name.has(word)) inName++;
                else if (base.has(word)) matched++;
            }
            matched += inName;
            if (inName === 0 || matched < 2) continue;
        }
        const item = { ref, exact, matched, inName };
        const before = best.findIndex((other) => compare(item, other) < 0);
        if (before < 0) {
            if (best.length < 20) best.push(item);
        } else {
            best.splice(before, 0, item);
            if (best.length > 20) best.pop();
        }
    }
    guard();
    return best.map((item) => item.ref);
}
