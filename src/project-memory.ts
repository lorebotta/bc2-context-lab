import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync, mkdirSync, openSync, closeSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openContextIndex } from "./bc2/retrieval/hybrid-search.ts";
import { safeForContext } from "./bc2/security/memory-policy.ts";
import { fail, failure } from "./bc2/security/scope-isolation.ts";
import { readSession, type Analysis } from "./bc2/integration/mcp-session.ts";
import { decodeBookmark, type PageRequest } from "./bc2/retrieval/source-page.ts";
import type { PackRequest } from "./bc2/retrieval/evidence-pack.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const ok = <T>(value: T) => ({ ok: true as const, value });
const MAX_NOTES = 512;
const MAX_EVENTS = 8192;
const MAX_BYTES = 4096;

function local(path: string) {
    if (path.startsWith("\\\\") || path.startsWith("//")) fail("SCOPE_DENIED");
    const folder = realpathSync.native(path);
    if (dirname(folder) === folder || folder.startsWith("\\\\") || !lstatSync(folder).isDirectory()) fail("SCOPE_DENIED");
    return folder;
}

function protectMetadata(info: BigIntStats, directory: boolean) {
    if (info.isSymbolicLink() ||
        (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n || info.size > 64 * 1024 * 1024) ||
        (process.platform !== "win32" && (Number(info.uid) !== process.getuid?.() || (info.mode & 0o077n))))
        fail("SCOPE_DENIED");
}

function protect(file: string, directory: boolean) {
    const info = lstatSync(file, { bigint: true });
    protectMetadata(info, directory);
    if (realpathSync.native(file) !== file) fail("SCOPE_DENIED");
    return info;
}

function protectSidecars(file: string) {
    for (const suffix of ["-journal", "-wal", "-shm"]) {
        const path = file + suffix;
        // SQLite can retire the journal between stat and realpath. On
        // Windows, a pending deletion can also yield EPERM or a retired
        // handle name. Require a fresh absence or a fully verified file.
        for (let attempt = 0; ; attempt++) {
            try {
                const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
                if (!info) break;
                protectMetadata(info, false);
                if (realpathSync.native(path) === path) break;
                if (process.platform !== "win32" || attempt >= 2 ||
                    lstatSync(path, { throwIfNoEntry: false })) fail("SCOPE_DENIED");
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (attempt >= 2 || !(code === "ENOENT" || (process.platform === "win32" && code === "EPERM")))
                    throw error;
            }
        }
    }
}

function openArchive(folder: string) {
    const home = local(homedir());
    const requested = resolve(folder);
    const path = local(requested);
    if (path === home) fail("SCOPE_DENIED");
    const { dev, ino } = lstatSync(path, { bigint: true });
    const scope = hash(JSON.stringify([path, String(dev), String(ino)]));
    const root = join(home, ".bc2-context-lab");
    mkdirSync(root, { mode: 0o700, recursive: true });
    const directory = protect(root, true);
    const file = join(root, scope + ".sqlite");
    if (!lstatSync(file, { throwIfNoEntry: false })) {
        let fd: number | undefined;
        try { fd = openSync(file, "wx", 0o600); }
        catch (error) {
            // Another client can win first creation. Validate its file through
            // exactly the same path as an existing archive before SQLite opens.
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        if (fd !== undefined) closeSync(fd);
    }
    const archive = protect(file, false);
    protectSidecars(file);
    // A long-running MCP server can outlive its checkout. Revalidate both
    // the path the client selected and the object behind the SQLite name.
    function verify() {
        if (realpathSync.native(requested) !== path) fail("SCOPE_DENIED");
        const project = lstatSync(path, { bigint: true });
        if (!project.isDirectory() || project.dev !== dev || project.ino !== ino) fail("SCOPE_DENIED");
        const dir = protect(root, true);
        if (directory.dev !== dir.dev || directory.ino !== dir.ino) fail("SCOPE_DENIED");
        const entry = protect(file, false);
        if (archive.dev !== entry.dev || archive.ino !== entry.ino) fail("SCOPE_DENIED");
        protectSidecars(file);
    }
    const db = new DatabaseSync(file, { allowExtension: false });
    try {
        db.exec(`PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1250; PRAGMA secure_delete=ON;
            PRAGMA synchronous=FULL; PRAGMA temp_store=MEMORY;
            CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, id TEXT NOT NULL, stamp INTEGER NOT NULL,
                digest TEXT NOT NULL, entry TEXT NOT NULL, removed INTEGER NOT NULL, body TEXT) STRICT;`);
        verify();
        return { db, scope, verify };
    } catch (error) {
        db.close();
        throw error;
    }
}

type Note = { id: string; seq: number; stamp: number; digest: string; body: string };
function screened(text: string) {
    if (!text.trim() || /[\0\p{Cs}]/u.test(text) || !safeForContext(text)) fail("SCOPE_DENIED");
    if (text.length > 2048 || Buffer.byteLength(text) > MAX_BYTES) fail("BUDGET_EXCEEDED");
}

// Original notes and deletion receipts live outside the disposable search index.
// The chain detects damage, not a local administrator rewriting the database.
export function projectMemory(folder: string, writable: boolean, analyzeNotes = false) {
    const { db, scope, verify } = openArchive(folder);
    let closed = false;
    let revoked = false;
    const revision = db.prepare("SELECT coalesce(max(seq),0) AS rev FROM events");
    // Connection-local counter for commits from another SQLite handle, even
    // when the journal length stays constant. Own writes advance seq instead.
    const dataVersion = db.prepare("PRAGMA data_version");
    const version = () => Number(dataVersion.get()!.data_version);
    function check() {
        assertOpen();
        try { verify(); }
        catch {
            revoked = true;
            discard();
            fail("SCOPE_DENIED");
        }
    }
    function assertOpen() {
        if (closed || revoked) fail("SCOPE_DENIED");
    }
    function current(rev: number, epoch: number) {
        // Per-note check. Path checks bracket the operation and run again
        // at MCP delivery, independent of how many notes the index reads.
        assertOpen();
        if (rev !== Number(revision.get()!.rev) || epoch !== version()) fail("STALE_REVISION");
    }
    const link = (prior: string, n: Omit<Note, "body">, removed: number) =>
        hash(JSON.stringify([scope, prior, n.seq, n.id, n.stamp, n.digest, removed]));
    // Private synchronous snapshot. MCP checks paths at dispatch and delivery.
    // Direct list and mutation callers bracket their own operations below.
    function snapshot() {
        assertOpen();
        const notes = new Map<string, Note>();
        let prior = "", rev = 0;
        const rows = db.prepare("SELECT * FROM events ORDER BY seq LIMIT ?").iterate(MAX_EVENTS + 1);
        for (const row of rows) {
            const note = row as unknown as Note;
            if (note.seq !== ++rev || rev > MAX_EVENTS || ![0, 1].includes(Number(row.removed)) ||
                link(prior, note, Number(row.removed)) !== row.entry) fail("INTEGRITY_ERROR");
            prior = String(row.entry);
            if (row.removed === 1) {
                const old = notes.get(note.id);
                if (!old || old.digest !== note.digest || old.body !== null || note.body !== null) fail("INTEGRITY_ERROR");
                notes.delete(note.id);
            } else {
                if (notes.has(note.id) || notes.size >= MAX_NOTES) fail("INTEGRITY_ERROR");
                notes.set(note.id, note);
            }
        }
        for (const note of notes.values()) {
            if (typeof note.body !== "string" || hash(note.body) !== note.digest) fail("INTEGRITY_ERROR");
            screened(note.body);
        }
        return { prior, rev, notes };
    }
    function change(input: { text: string } | { remove: string } | { remove: string; text: string }, signal?: AbortSignal) {
        check();
        if (!writable || signal?.aborted) fail("SCOPE_DENIED");
        if ("text" in input) screened(input.text);
        db.exec("BEGIN IMMEDIATE");
        try {
            const { notes, rev, prior } = snapshot();
            const old = "remove" in input ? notes.get(input.remove) : undefined;
            if ("remove" in input && !old) fail("SOURCE_GONE");
            let addition: { text: string; digest: string } | undefined;
            if ("text" in input) {
                const digest = hash(input.text);
                const known = [...notes.values()].find(n => n.digest === digest && n.body === input.text);
                if (known) {
                    if (old && known.id !== old.id) throw new Error("DUPLICATE_NOTE");
                    check();
                    db.exec("COMMIT");
                    return { id: known.id, revision: rev, verified: false, duplicate: true };
                }
                // Reserve one future deletion per active note. A correction adds
                // two events but leaves the number of active notes unchanged.
                if ((!old && notes.size >= MAX_NOTES) || rev + notes.size + 2 > MAX_EVENTS) fail("BUDGET_EXCEEDED");
                addition = { text: input.text, digest };
            }
            const insert = db.prepare("INSERT INTO events VALUES(?,?,?,?,?,?,?)");
            const stamp = Date.now();
            let seq = rev, head = prior;
            function append(id: string, digest: string, body: string | null) {
                if (signal?.aborted) fail("CANCELLED");
                const removed = Number(body === null);
                const note = { id, seq: ++seq, stamp, digest };
                head = link(head, note, removed);
                if (insert.run(seq, id, stamp, digest, head, removed, body).changes !== 1) fail("INTEGRITY_ERROR");
                return id;
            }
            if (old) {
                if (db.prepare("UPDATE events SET body=NULL WHERE seq=? AND body IS NOT NULL").run(old.seq).changes !== 1)
                    fail("INTEGRITY_ERROR");
                append(old.id, old.digest, null);
            }
            const id = addition ? append(randomUUID(), addition.digest, addition.text) : old?.id;
            if (!id) fail("INTEGRITY_ERROR");
            check();
            discard();
            db.exec("COMMIT");
            return { id, revision: seq, verified: false, duplicate: false };
        } catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    }

    const signals = new WeakMap<AbortSignal, () => void>();
    const allowed = new Set(["open", "ingest", "load", "index", "pack", "search", "status"]);
    if (analyzeNotes) for (const action of ["plan", "aggregate", "bookmark"]) allowed.add(action);
    // At most one idle index, never shared by concurrent calls. Keep the
    // request's cancellation signal and deadline out of the reusable host.
    type Index = ReturnType<typeof openContextIndex>;
    let idle: { index: Index; rev: number; epoch: number; timer: NodeJS.Timeout } | undefined;
    function discard() {
        if (!idle) return;
        clearTimeout(idle.timer);
        idle.index.close();
        idle = undefined;
    }
    function makeIndex(notes: Map<string, Note>, rev: number, epoch: number) {
        return openContextIndex({
            authorize: action => allowed.has(action)
                ? { principalId: "os-owner", scopeId: scope, sessionId: "memory", version: 1 } : null,
            localElisions: true, localTypos: true, localProximity: true,
            localQueryPlanning: analyzeNotes, localAggregation: analyzeNotes,
            localTokenizer: { revision: "bytes-v1", count: text => ({ revision: "bytes-v1", upper: Buffer.byteLength(text) }) },
            async readSource(s, originRef, active) {
                if (active.aborted) fail("CANCELLED");
                current(rev, epoch);
                const n = notes.get(originRef);
                return n ? { ...s, originRef, seq: n.seq, occurredAt: n.stamp, visibility: "indexable", bytes: Buffer.from(n.body) } : null;
            },
        });
    }
    async function read(kind: "search" | "load" | "pack" | "analyze", args: PageRequest | PackRequest | Analysis | { query: string }, signal: AbortSignal) {
        const start = performance.now();
        try {
            assertOpen();
            const epoch = version();
            if (idle && idle.epoch !== epoch) discard();
            const { rev, notes } = snapshot();
            const checkRequest = () => {
                if (signal.aborted) fail("CANCELLED");
                if (performance.now() - start > 3000) fail("BUDGET_EXCEEDED");
            };
            const guard = () => {
                checkRequest();
                current(rev, epoch);
            };
            signals.set(signal, guard);
            if ("revision" in args && args.revision !== undefined && args.revision !== rev) fail("STALE_REVISION");
            if (kind === "analyze") {
                if (!analyzeNotes || !("operation" in args)) fail("SCOPE_DENIED");
                if (args.operation === "count" && notes.size > 64) fail("BUDGET_EXCEEDED");
            }
            guard();
            if (idle && idle.rev !== rev) discard();
            const cached = idle;
            if (cached) {
                clearTimeout(cached.timer);
                idle = undefined;
            }
            const dbIndex = cached?.index ?? makeIndex(notes, rev, epoch);
            let reusable = false;
            try {
                if (!cached) {
                    for (const originRef of notes.keys()) {
                        // readSource checks the archive at each actual access.
                        checkRequest();
                        const added = await dbIndex.ingest({ originRef }, signal);
                        if (!added.ok) {
                            guard();
                            return added;
                        }
                    }
                }
                guard();
                if (kind === "analyze" && "operation" in args) {
                    // The ephemeral index has one revision per active note.
                    // Only the durable journal revision may cross the MCP boundary.
                    const input = { query: args.query, format: args.format, revision: notes.size, maxTokens: 65536 };
                    const count = args.operation === "count";
                    const result = count
                        ? await dbIndex.aggregate({ ...input, maxEvents: 64, maxReadBytes: 2 * 64 * MAX_BYTES }, signal)
                        : await dbIndex.planSearch(input, signal);
                    guard();
                    if (!result.ok) return result;
                    const data = JSON.parse(result.value.json);
                    if (count) {
                        if (result.incomplete || data.status !== "exact" || data.covered !== notes.size) fail("BUDGET_EXCEEDED");
                        reusable = true;
                        return ok({ authority: "data", revision: rev, status: "exact", covered: data.covered,
                            lines: data.lines, counts: data.counts });
                    }
                    // A bookmark is scoped to the temporary index. Expose the
                    // underlying chunk reference for the existing bc2_load tool.
                    const steps = data.steps.map((step: { lines: number[]; status: string; matches: { ref: string; sha256: string }[] }) => ({
                        lines: step.lines, status: step.status,
                        matches: step.matches.map(match => ({ ...decodeBookmark(match.ref), sha256: match.sha256 })),
                    }));
                    reusable = true;
                    return ok({ authority: "data", revision: rev, incomplete: !!result.incomplete, steps });
                }
                if (kind === "load") {
                    const page = await dbIndex.load({ ...args as PageRequest, revision: notes.size || undefined }, signal);
                    guard();
                    if (!page.ok) return page;
                    reusable = true;
                    return ok({ ...page.value, receipt: { ...page.value.receipt, revision: rev } });
                }
                if (kind === "pack") {
                    const pack = await dbIndex.pack(args as PackRequest, signal);
                    guard();
                    if (!pack.ok) return pack;
                    const json = JSON.stringify({ ...JSON.parse(pack.value.json), revision: rev });
                    const bytes = Buffer.byteLength(json);
                    if (bytes > (args as PackRequest).maxTokens! || bytes > ((args as PackRequest).maxBytes ?? 65536))
                        fail("BUDGET_EXCEEDED");
                    reusable = true;
                    return { ...pack, value: { ...pack.value, json, bytes, revision: rev,
                        tokens: { ...pack.value.tokens, upper: bytes } } };
                }
                const hits = await dbIndex.search(args as { query: string }, signal);
                guard();
                if (!hits.ok) return hits;
                reusable = true;
                return { ...hits, value: hits.value.map(hit => ({ ...hit, revision: rev })) };
            } finally {
                if (reusable && !idle && !revoked && !closed) {
                    idle = { index: dbIndex, rev, epoch, timer: setTimeout(discard, 3000).unref() };
                } else dbIndex.close();
            }
        } catch (error) { return failure(error); }
    }
    const port = {
        status() {
            const { rev, notes } = snapshot();
            return ok({ revision: rev, notes: notes.size, writable, capacity: MAX_NOTES, analyzeNotes });
        },
        analyze: analyzeNotes ? (args: Analysis, signal: AbortSignal) => read("analyze", args, signal) : undefined,
        search: (args: { query: string }, signal: AbortSignal) => read("search", args, signal),
        pack: (args: PackRequest, signal: AbortSignal) => read("pack", args, signal),
        async load(args: PageRequest, signal: AbortSignal) {
            const result = await read("load", args, signal);
            if (!result.ok) return result;
            if (!("receipt" in result.value)) fail("INTEGRITY_ERROR");
            return ok(result.value);
        },
        remember: writable ? async (text: string, signal: AbortSignal) => {
            try {
                const saved = change({ text }, signal);
                const epoch = version();
                signals.set(signal, () => current(saved.revision, epoch));
                return ok(saved);
            } catch (e) { return failure(e); }
        } : undefined,
    };
    return {
        list() {
            check();
            const result = [...snapshot().notes.values()].map(({ id, stamp, body }) => ({ id, stamp, body }));
            check();
            return result;
        },
        remember: (text: string) => change({ text }),
        replace: (remove: string, text: string) => change({ remove, text }),
        forget: (remove: string) => change({ remove }),
        connect: () => readSession(port, true, check, signals, () => {}, "project"),
        close() { closed = true; discard(); db.close(); },
    };
}
