import type { Annotation } from "./semantic.js";

export function conflicts(a: Annotation | null, b: Annotation | null) {
    if (!a?.validity || !b?.validity || a.subject !== b.subject || a.predicate !== b.predicate || a.kind !== b.kind)
        return false;
    if (a.validity.from >= (b.validity.until ?? Infinity) || b.validity.from >= (a.validity.until ?? Infinity))
        return false;
    if (a.object === b.object) return a.negative !== b.negative;
    return a.exclusive && b.exclusive && !a.negative && !b.negative;
}
