import { posix } from "node:path";
import { fail } from "../security/scope-isolation.js";
import type { ParsedFile, SymbolSpan } from "./ast-index.js";

type Location = { file: string; entry: { tree: ParsedFile }; span: SymbolSpan };
type Links = Map<string, string[]>;
function resolveFile(from: string, spec: string, files: Set<string>) {
    if (!/^\.\.?\//.test(spec) || spec.includes("\\")) return;
    const path = posix.normalize(posix.join(posix.dirname(from), spec));
    if (path.startsWith("../") || path === "..") return;
    const base = path.replace(/\.[cm]?jsx?$/, "");
    const options = new Set([path]);
    for (const ext of [".ts", ".js", ".tsx", ".jsx", ".mts", ".mjs", ".cts", ".cjs"]) {
        options.add(base + ext);
        options.add(base + "/index" + ext);
    }
    const matches = [...options].filter((p) => files.has(p));
    return matches.length === 1 ? matches[0] : undefined;
}
function add(links: Links, from: string, to: string) {
    const list = links.get(from);
    if (list) list.push(to);
    else links.set(from, [to]);
}

// Syntactic hints only. Resolve direct identifier calls to a unique
// definition in this file or one named relative import in the selection.
export function dependencies(refs: ReadonlyMap<string, Location>, files: Set<string>, tick: () => void) {
    const names = new Map<string, string | null>();
    const callees: Links = new Map(),
        callers: Links = new Map();
    const key = (path: string, name: string) => path + "\0" + name;
    for (const [ref, { file, span }] of refs) {
        if (span.kind !== "function") continue;
        const id = key(file, span.name);
        names.set(id, names.has(id) ? null : ref);
    }
    let steps = 0;
    for (const [ref, { file, entry, span }] of refs) {
        const targets = new Set<string>();
        for (const name of entry.tree.direct.get(span) ?? []) {
            if (++steps > 32768) fail("BUDGET_EXCEEDED");
            if (steps % 256 === 0) tick();
            const binding = entry.tree.bindings.get(name);
            let id = key(file, name);
            if (binding === null) continue;
            if (binding) {
                if (names.has(id)) continue;
                const path = resolveFile(file, binding.path, files);
                if (!path) continue;
                id = key(path, binding.imported);
            }
            const target = names.get(id);
            if (target && target !== ref) targets.add(target);
        }
        for (const target of targets) {
            add(callees, ref, target);
            add(callers, target, ref);
        }
    }
    for (const list of [...callees.values(), ...callers.values()]) list.sort();
    return { callees, callers };
}
export function walk(links: Links, root: string) {
    const seen = new Set([root]);
    const queue = [{ ref: root, depth: 0 }];
    const steps: { via: string; ref: string; depth: number }[] = [];
    let visits = 0;
    for (const { ref: via, depth } of queue) {
        if (depth >= 2) continue;
        for (const ref of links.get(via) ?? []) {
            if (++visits > 200) return { steps, incomplete: true };
            if (seen.has(ref)) continue;
            if (steps.length === 20) return { steps, incomplete: true };
            seen.add(ref);
            queue.push({ ref, depth: depth + 1 });
            steps.push({ via, ref, depth: depth + 1 });
        }
    }
    return { steps, incomplete: false };
}
