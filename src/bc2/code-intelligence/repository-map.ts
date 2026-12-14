import { dependencies, walk } from "./dependency-graph.ts";
import { symbolRefs } from "./symbol-search.ts";
import type ts from "typescript";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, join, resolve, isAbsolute } from "node:path";
import { safeForContext } from "../security/memory-policy.ts";
import { fail, failure, opaque, pinGrant, type ContextHost, type Membership } from "../security/scope-isolation.ts";
import { parseSymbols, type ParsedFile, type SymbolSpan } from "./ast-index.ts";

export interface Snapshot {
    repoId: string;
    commit: string;
    overlayHash: string;
}
interface Host extends Pick<ContextHost, "authorize"> {
    readonly typescript: typeof ts;
    readonly root: string;
    currentSnapshot(scope: Membership): Snapshot;
    // The trusted host supplies the tracked/allowed list and enforces ignore,
    // submodule, generated and repository membership policy on each lookup.
    allowFile(scope: Membership, path: string, snapshot: Readonly<Snapshot>): boolean;
}
type Entry = { hash: string; tree: ParsedFile };
type Location = { file: string; entry: Entry; span: SymbolSpan };
type Catalog = {
    graph: ReturnType<typeof dependencies>;
    files: Map<string, Entry>;
    refs: Map<string, Location>;
    snapshot: Snapshot;
    key: string;
};
const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function permitted(path: string) {
    return (
        typeof path === "string" &&
        path.length <= 512 &&
        /\.[cm]?[jt]sx?$/.test(path) &&
        !/(?:^|\/)(?:node_modules|vendor|dist|build|target|generated|coverage|__generated__)(?:\/|$)|\.(?:min|bundle|generated)\.|\.d\.ts$/i.test(
            path,
        ) &&
        path
            .split("/")
            .every(
                (p) =>
                    /^[\p{L}\p{N}_@-][\p{L}\p{N}_.@-]{0,127}$/u.test(p) &&
                    !p.endsWith(".") &&
                    !/^(?:con|nul|prn|aux|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p),
            ) &&
        safeForContext(path)
    );
}
function readLocal(root: string, path: string) {
    try {
        const parts = path.split("/");
        let full = root;
        for (const [i, piece] of parts.entries()) {
            full = join(full, piece);
            const item = lstatSync(full);
            if (item.isSymbolicLink() || (i < parts.length - 1 && !item.isDirectory())) fail("SCOPE_DENIED");
        }
        const info = lstatSync(full);
        if (!info.isFile() || info.nlink !== 1 || realpathSync.native(full) !== full) fail("SCOPE_DENIED");
        if (info.size > 131072) fail("BUDGET_EXCEEDED");
        const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
            const opened = fstatSync(fd);
            if (
                !opened.isFile() ||
                opened.dev !== info.dev ||
                opened.ino !== info.ino ||
                opened.size !== info.size ||
                opened.nlink !== 1
            )
                fail("STALE_REVISION");
            const data = Buffer.alloc(opened.size);
            for (let pos = 0; pos < data.length;) {
                const n = readSync(fd, data, pos, data.length - pos, pos);
                if (n === 0) fail("STALE_REVISION");
                pos += n;
            }
            const final = fstatSync(fd);
            if (final.size !== opened.size || final.mtimeMs !== opened.mtimeMs || final.ctimeMs !== opened.ctimeMs)
                fail("STALE_REVISION");
            if (data.includes(0)) fail("SCOPE_DENIED");
            const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
            if (!safeForContext(text) || /@generated\b|auto-generated/i.test(text.slice(0, 512))) fail("SCOPE_DENIED");
            return { data, text, hash: sha(data) };
        } finally {
            closeSync(fd);
        }
    } catch (err) {
        const { code } = failure(err);
        fail(code === "INTEGRITY_ERROR" ? "SOURCE_GONE" : code);
    }
}
export function openRepositoryIndex(host: Host) {
    const { scope, check } = pinGrant(host);
    check("repo");
    const { root, typescript: api } = host;
    try {
        if (
            !api?.version ||
            !isAbsolute(root) ||
            dirname(root) === root ||
            resolve(root) !== root ||
            root.startsWith("\\\\") ||
            root.startsWith("//") ||
            realpathSync.native(root) !== root ||
            !lstatSync(root).isDirectory()
        )
            fail("SCOPE_DENIED");
    } catch {
        fail("SCOPE_DENIED");
    }
    const getSnapshot = host.currentSnapshot.bind(host),
        allow = host.allowFile.bind(host);
    let catalog: Catalog | undefined;
    let closed = false;
    const parser = api.version;
    function current() {
        try {
            const { repoId, commit, overlayHash } = getSnapshot(scope);
            if (
                !opaque(repoId) ||
                !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) ||
                !/^[a-f0-9]{64}$/.test(overlayHash) ||
                api.version !== parser
            )
                fail("SCOPE_DENIED");
            const snapshot = Object.freeze({ repoId, commit, overlayHash });
            return {
                snapshot,
                key: sha(JSON.stringify([1, scope.scopeId, scope.sessionId, repoId, commit, overlayHash, parser])),
            };
        } catch {
            fail("SCOPE_DENIED");
        }
    }
    function run<T>(
        op: "index" | "search" | "load",
        signal: AbortSignal | undefined,
        work: (
            state: ReturnType<typeof current>,
            guard: () => void,
            read: (path: string) => ReturnType<typeof readLocal>,
        ) => T,
    ) {
        const selected = catalog;
        const end = performance.now() + 2000;
        function guard() {
            if (closed) fail("SCOPE_DENIED");
            if (signal?.aborted) fail("CANCELLED");
            if (performance.now() >= end) fail("BUDGET_EXCEEDED");
            check("repo", op, "load");
            if (catalog !== selected) fail("STALE_REVISION");
        }
        try {
            guard();
            const state = current();
            if (op !== "index" && catalog?.key !== state.key) fail("STALE_REVISION");
            function checkFiles(files: Iterable<string>) {
                for (const path of files) {
                    if (allow(scope, path, state.snapshot) !== true) fail("SCOPE_DENIED");
                }
                guard();
            }
            if (op !== "index") checkFiles(catalog!.files.keys());
            const readSet = new Set<string>();
            let total = 0;
            function read(path: string) {
                guard();
                if (!permitted(path) || allow(scope, path, state.snapshot) !== true) fail("SCOPE_DENIED");
                guard();
                if (current().key !== state.key) fail("STALE_REVISION");
                readSet.add(path);
                const item = readLocal(root, path);
                total += item.data.length;
                if (total > 4 * 1024 * 1024) fail("BUDGET_EXCEEDED");
                guard();
                if (allow(scope, path, state.snapshot) !== true) fail("SCOPE_DENIED");
                return item;
            }
            function recheck() {
                guard();
                checkFiles(op === "search" ? selected!.files.keys() : readSet);
                if (current().key !== state.key) fail("STALE_REVISION");
                guard();
            }
            let value: T;
            try {
                value = work(state, guard, read);
            } catch (error) {
                if (op === "search" && failure(error).code === "NO_MATCH") recheck();
                throw error;
            }
            recheck();
            return { ok: true as const, value };
        } catch (err) {
            return failure(err);
        }
    }
    function evidence(loc: Location, ref: string, bytes: Buffer, snapshot: Snapshot) {
        const { span, file, entry } = loc;
        const { repoId, commit, overlayHash } = snapshot;
        return {
            ...span,
            ref,
            path: file,
            imports: entry.tree.imports,
            repoId,
            commit,
            overlayHash,
            resolution: "syntactic" as const,
            citation: repoId + "/" + file + "@" + commit + ":L" + span.startLine + "-L" + span.endLine,
            sha256: sha(bytes.subarray(span.startByte, span.endByte)),
        };
    }
    function reader(
        known: Catalog,
        read: (path: string) => ReturnType<typeof readLocal>,
        guard: () => void,
        snapshot: Snapshot,
    ) {
        const loaded = new Map<string, Buffer>();
        return (ref: string) => {
            guard();
            const loc = known.refs.get(ref);
            if (!loc) fail("SOURCE_GONE");
            let bytes = loaded.get(loc.file);
            if (!bytes) {
                const item = read(loc.file);
                if (item.hash !== loc.entry.hash) fail("STALE_REVISION");
                bytes = item.data;
                loaded.set(loc.file, bytes);
            }
            return evidence(loc, ref, bytes, snapshot);
        };
    }
    return {
        refresh(paths: readonly string[], signal?: AbortSignal) {
            let pending: Catalog | undefined;
            const result = run("index", signal, (state, guard, read) => {
                if (!Array.isArray(paths) || paths.length > 256) fail("BUDGET_EXCEEDED");
                const files = new Map<string, Entry>(),
                    refs = new Map<string, Location>();
                let parsed = 0,
                    parseErrors = 0;
                const names = new Set<string>();
                for (const path of paths) {
                    if (!permitted(path) || names.has(path.toLowerCase())) fail("SCOPE_DENIED");
                    names.add(path.toLowerCase());
                    const { text, hash } = read(path);
                    const old = catalog?.files.get(path);
                    const reuse = old?.hash === hash && catalog?.snapshot.repoId === state.snapshot.repoId;
                    const tree = reuse ? old.tree : parseSymbols(api, path, text, guard);
                    guard();
                    if (!reuse) parsed++;
                    if (tree.parseError) parseErrors++;
                    const entry = { tree, hash };
                    files.set(path, entry);
                    for (const span of tree.symbols) {
                        if (refs.size >= 4096) fail("BUDGET_EXCEEDED");
                        const ref = sha(
                            JSON.stringify([state.key, path, hash, span.startByte, span.endByte, span.name]),
                        );
                        if (refs.has(ref)) fail("INTEGRITY_ERROR");
                        refs.set(ref, { file: path, entry, span });
                    }
                }
                pending = { ...state, files, refs, graph: dependencies(refs, new Set(files.keys()), guard) };
                return { parsed, parseErrors, symbols: refs.size };
            });
            if (result.ok) catalog = pending;
            return result;
        },
        find(input: { symbol: string }, signal?: AbortSignal) {
            return run("search", signal, (state, guard, read) => {
                if (
                    !input ||
                    Object.keys(input).length !== 1 ||
                    !Object.hasOwn(input, "symbol") ||
                    typeof input.symbol !== "string" ||
                    input.symbol.length > 256 ||
                    !safeForContext(input.symbol)
                )
                    fail("SCOPE_DENIED");
                const results = [];
                const known = catalog!;
                const verify = reader(known, read, guard, state.snapshot);
                for (const [ref, loc] of known.refs) {
                    if (loc.span.name !== input.symbol) continue;
                    results.push(verify(ref));
                    if (results.length >= 20) break;
                }
                if (!results.length) fail("NO_MATCH");
                return results;
            });
        },
        searchSymbols(input: { query: string }, signal?: AbortSignal) {
            return run("search", signal, (state, guard, read) => {
                const known = catalog!;
                const refs = symbolRefs(input, known.refs, guard);
                if (!refs.length) fail("NO_MATCH");
                return refs.map(reader(known, read, guard, state.snapshot));
            });
        },
        trace(input: { ref: string; direction: "callers" | "callees" }, signal?: AbortSignal) {
            return run("search", signal, (state, guard, read) => {
                if (
                    !input ||
                    Object.keys(input).length !== 2 ||
                    !Object.hasOwn(input, "ref") ||
                    !Object.hasOwn(input, "direction") ||
                    typeof input.ref !== "string" ||
                    !/^[a-f0-9]{64}$/.test(input.ref) ||
                    !["callers", "callees"].includes(input.direction)
                )
                    fail("SCOPE_DENIED");
                const known = catalog!;
                const verify = reader(known, read, guard, state.snapshot);
                const root = verify(input.ref);
                const { steps, incomplete } = walk(known.graph[input.direction], input.ref);
                if (!steps.length) fail("NO_MATCH");
                return {
                    root,
                    incomplete,
                    hits: steps.map(({ ref, via, depth }) => ({ via, depth, evidence: verify(ref) })),
                };
            });
        },
        load(input: { ref: string; cursor?: number }, signal?: AbortSignal) {
            return run("load", signal, (state, _guard, read) => {
                if (
                    !input ||
                    Object.keys(input).some((k) => k !== "ref" && k !== "cursor") ||
                    !Object.hasOwn(input, "ref") ||
                    typeof input.ref !== "string" ||
                    !/^[a-f0-9]{64}$/.test(input.ref)
                )
                    fail("SCOPE_DENIED");
                const loc = catalog!.refs.get(input.ref);
                if (!loc) fail("SOURCE_GONE");
                const { data, hash } = read(loc.file);
                if (hash !== loc.entry.hash) fail("STALE_REVISION");
                const { startByte, endByte } = loc.span;
                const start = input.cursor === undefined ? startByte : input.cursor;
                if (
                    !Number.isSafeInteger(start) ||
                    start < startByte ||
                    start >= endByte ||
                    (data[start] & 192) === 128
                )
                    fail("SCOPE_DENIED");
                let end = Math.min(endByte, start + 16384);
                while (end < endByte && (data[end] & 192) === 128) end--;
                const bytes = Uint8Array.from(data.subarray(start, end));
                return {
                    authority: "data" as const,
                    receipt: evidence(loc, input.ref, data, state.snapshot),
                    bytes,
                    range: { startByte: start, endByte: end, sha256: sha(bytes) },
                    nextByte: end < endByte ? end : null,
                };
            });
        },
        close() {
            closed = true;
            catalog = undefined;
        },
    };
}
