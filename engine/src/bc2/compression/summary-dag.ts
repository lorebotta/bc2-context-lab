import { createHash } from "node:crypto";
import type { SqliteDatabase } from "../../storage/driver.js";
import { fail, opaque, type Membership } from "../security/scope-isolation.js";
import { sourceChunks, revision, verified, verifySpan } from "../memory/episodic.js";
import { addVectors } from "../retrieval/vector-index.js";

export type Source = ReturnType<typeof verified>;
type Receipt = {
    id: string;
    generation: 1 | 2;
    sourceRevision: number;
    modelId: string;
    promptVersion: string;
    tokenizer: string;
    createdAt: number;
    inputTokens: number;
    outputTokens: number;
};
type Picked = { kind: string; ref: string; startByte: number; endByte: number };
type Entry = Omit<Picked, "kind"> & { text: string; kind?: string };
type Row = Receipt & { picks: string; sha256: string };
type Edge = { ordinal: number; chunk: string | null; child: string | null };
export type Manifest = { generation: 1 | 2; edges: string[]; refs: string[][]; sources: Source[]; entries: Entry[] };
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const idOk = (id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
const valid = (n: number) => Number.isSafeInteger(n) && n > 0;
const version = (db: SqliteDatabase) =>
    (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;

export function addSummaries(db: SqliteDatabase) {
    if (version(db) < 3) addVectors(db);
    db.exec(`
CREATE TABLE bc2_summary(
 scope_id TEXT NOT NULL, session_id TEXT NOT NULL, id TEXT NOT NULL CHECK(length(id)=64),
 generation INTEGER NOT NULL CHECK(generation IN (1,2)), source_rev INTEGER NOT NULL CHECK(source_rev>0),
 model_id TEXT NOT NULL, prompt_version TEXT NOT NULL, tokenizer TEXT NOT NULL, created_at INTEGER NOT NULL,
 input_tokens INTEGER NOT NULL CHECK(input_tokens BETWEEN 1 AND 50000),
 output_tokens INTEGER NOT NULL CHECK(output_tokens>0 AND output_tokens<input_tokens),
 picks TEXT NOT NULL CHECK(length(CAST(picks AS BLOB)) BETWEEN 1 AND 8192),
 sha256 TEXT NOT NULL CHECK(length(sha256)=64),
 PRIMARY KEY(scope_id,session_id,id),
 FOREIGN KEY(scope_id,session_id) REFERENCES bc2_session(scope_id,id)
) STRICT;
CREATE UNIQUE INDEX bc2_chunk_scope_id ON bc2_chunk(scope_id,session_id,id);
CREATE TABLE bc2_summary_child(
 scope_id TEXT NOT NULL,session_id TEXT NOT NULL,parent_id TEXT NOT NULL, ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 31),
 child_summary_id TEXT,child_chunk_id TEXT,
 CHECK((child_chunk_id IS NULL)<>(child_summary_id IS NULL)),
 PRIMARY KEY(scope_id,session_id,parent_id,ordinal),
 FOREIGN KEY(scope_id,session_id,parent_id) REFERENCES bc2_summary(scope_id,session_id,id) ON DELETE CASCADE,
 FOREIGN KEY(scope_id,session_id,child_summary_id) REFERENCES bc2_summary(scope_id,session_id,id),
 FOREIGN KEY(scope_id,session_id,child_chunk_id) REFERENCES bc2_chunk(scope_id,session_id,id)
) STRICT;
CREATE INDEX bc2_summary_by_chunk ON bc2_summary_child(scope_id,session_id,child_chunk_id);
CREATE INDEX bc2_summary_by_child ON bc2_summary_child(scope_id,session_id,child_summary_id);
PRAGMA user_version=4;`);
}

function validateSources(sources: Source[]) {
    if (!sources.length || sources.length > 8 || sources.reduce((n, s) => n + s.bytes.length, 0) > 65536)
        fail("BUDGET_EXCEEDED");
    for (let i = 1; i < sources.length; i++) if (sources[i].seq !== sources[i - 1].seq + 1) fail("INTEGRITY_ERROR");
}

// Only for the private index. Derive canonical chunks from the verified
// source again, including rows not selected for display.
export function leaf(db: SqliteDatabase, scope: Membership, origins: string[]): Manifest {
    if (!origins.length || origins.length > 8) fail("BUDGET_EXCEEDED");
    const sources: Source[] = [],
        entries: Entry[] = [],
        refs: string[][] = [];
    for (const originRef of origins) {
        const rows = sourceChunks(db, scope, originRef);
        const first = rows[0];
        const bytes = Buffer.from(rows.map((row) => row.indexed).join(""));
        const event = verified(scope, originRef, {
            ...scope,
            originRef,
            seq: first.seq,
            occurredAt: first.occurredAt,
            visibility: "indexable",
            bytes,
        });
        verifySpan(scope, event, rows, { ref: first.ref, startByte: 0, endByte: bytes.length });
        sources.push(event);
        refs.push(rows.map((row) => row.ref));
        validateSources(sources);
        for (const { ref, startByte, endByte, indexed: text } of rows) entries.push({ ref, startByte, endByte, text });
    }
    if (entries.length > 32) fail("BUDGET_EXCEEDED");
    return { generation: 1, edges: entries.map((e) => e.ref), refs, sources, entries };
}
export function summaryKey(
    scope: Membership,
    plan: Manifest,
    config: Pick<Receipt, "modelId" | "promptVersion" | "tokenizer">,
) {
    return hash([
        "summary-v1",
        scope.scopeId,
        scope.sessionId,
        plan.generation,
        plan.edges,
        hash(plan.entries),
        plan.sources.map((e) => [e.seq, e.sha256]),
        config.modelId,
        config.promptVersion,
        config.tokenizer,
    ]);
}

// A selector may classify spans. It never supplies the stored prose.
const kinds = new Set(["objective", "decision", "constraint", "fact", "result", "error", "todo", "uncertain"]);
export function project(plan: Manifest, raw: string) {
    if (typeof raw !== "string" || raw.length > 8192 || Buffer.byteLength(raw) > 8192) fail("INTEGRITY_ERROR");
    let values: unknown;
    try {
        values = JSON.parse(raw);
    } catch {
        fail("INTEGRITY_ERROR");
    }
    if (!Array.isArray(values) || !values.length || values.length > 32) fail("INTEGRITY_ERROR");
    let cursor = 0;
    const entries: Entry[] = [],
        picks: Picked[] = [];
    const covered = new Set<string>();
    for (const value of values) {
        if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 4)
            fail("INTEGRITY_ERROR");
        const { kind, ref, startByte, endByte } = value as Picked;
        if (
            !kinds.has(kind) ||
            !idOk(ref) ||
            !Number.isSafeInteger(startByte) ||
            !valid(endByte) ||
            startByte >= endByte
        )
            fail("INTEGRITY_ERROR");
        while (
            cursor < plan.entries.length &&
            (plan.entries[cursor].ref !== ref || startByte >= plan.entries[cursor].endByte)
        )
            cursor++;
        const source = plan.entries[cursor];
        if (
            !source ||
            startByte < source.startByte ||
            endByte > source.endByte ||
            (source.kind && source.kind !== kind)
        )
            fail("INTEGRITY_ERROR");
        const prior = picks.at(-1);
        if (prior?.ref === ref && startByte < prior.endByte) fail("INTEGRITY_ERROR");
        const bytes = Buffer.from(source.text);
        const start = startByte - source.startByte,
            end = endByte - source.startByte;
        if ((bytes[start] & 192) === 128 || (end < bytes.length && (bytes[end] & 192) === 128)) fail("INTEGRITY_ERROR");
        const text = bytes.subarray(start, end).toString("utf8");
        if (!text.trim()) fail("INTEGRITY_ERROR");
        const pick = { kind, ref, startByte, endByte };
        picks.push(pick);
        entries.push({ ...pick, text });
        covered.add(ref);
    }
    // A selection may skip chunks, but never a complete event. The
    // permanent edges retain all chunks of all events in original order.
    if (plan.refs.some((refs) => !refs.some((ref) => covered.has(ref)))) fail("INTEGRITY_ERROR");
    return { entries, picks: JSON.stringify(picks) };
}

function checksum(receipt: Receipt, picks: string) {
    const { id, generation, sourceRevision, modelId, promptVersion, tokenizer, createdAt, inputTokens, outputTokens } =
        receipt;
    return hash([
        id,
        generation,
        sourceRevision,
        modelId,
        promptVersion,
        tokenizer,
        createdAt,
        inputTokens,
        outputTokens,
        picks,
    ]);
}

export function aggregate(db: SqliteDatabase, scope: Membership, children: string[], rev: number): Manifest {
    if (children.length < 2 || children.length > 8) fail("INTEGRITY_ERROR");
    const refs: string[][] = [],
        sources: Source[] = [],
        entries: Entry[] = [];
    for (const id of children) {
        const node = readSummary(db, scope, id, rev, true);
        if (!node) fail("SOURCE_GONE");
        refs.push(...node.plan.refs);
        sources.push(...node.plan.sources);
        validateSources(sources);
        entries.push(...node.entries);
    }
    return { generation: 2, edges: children, sources, refs, entries };
}

export function readSummary(
    db: SqliteDatabase,
    scope: Membership,
    id: string,
    rev: number,
    leafOnly = false,
): { plan: Manifest; receipt: Receipt; entries: Entry[] } | undefined {
    if (!idOk(id)) fail("SCOPE_DENIED");
    if (version(db) < 4) return;
    const args = [scope.scopeId, scope.sessionId, id];
    const row = db
        .prepare(
            `SELECT id,generation,source_rev AS sourceRevision,model_id AS modelId,prompt_version AS promptVersion,
        tokenizer,created_at AS createdAt,input_tokens AS inputTokens,output_tokens AS outputTokens,picks,sha256
        FROM bc2_summary WHERE scope_id=? AND session_id=? AND id=?`,
        )
        .get(...args) as Row | undefined;
    if (!row) return;
    const { picks, sha256, ...receipt } = row;
    if (
        !valid(receipt.sourceRevision) ||
        receipt.sourceRevision > rev ||
        !valid(receipt.createdAt) ||
        !opaque(receipt.modelId) ||
        !opaque(receipt.promptVersion) ||
        !opaque(receipt.tokenizer) ||
        checksum(receipt, picks) !== sha256 ||
        (leafOnly && row.generation !== 1)
    )
        fail("INTEGRITY_ERROR");
    const edges = db
        .prepare(
            `SELECT ordinal,child_summary_id AS child,child_chunk_id AS chunk
        FROM bc2_summary_child WHERE scope_id=? AND session_id=? AND parent_id=? ORDER BY ordinal LIMIT 33`,
        )
        .all(...args) as Edge[];
    if (!edges.length || edges.length > 32 || edges.some((edge, i) => edge.ordinal !== i)) fail("INTEGRITY_ERROR");
    let plan: Manifest;
    if (row.generation === 1) {
        const origins: string[] = [];
        const find = db.prepare(
            "SELECT origin_ref AS origin FROM bc2_chunk WHERE scope_id=? AND session_id=? AND id=?",
        );
        for (const e of edges) {
            if (e.child !== null || !idOk(e.chunk)) fail("INTEGRITY_ERROR");
            const part = find.get(scope.scopeId, scope.sessionId, e.chunk) as { origin: string } | undefined;
            if (!part) fail("INTEGRITY_ERROR");
            if (part.origin !== origins.at(-1)) origins.push(part.origin);
        }
        plan = leaf(db, scope, origins);
        if (plan.edges.length !== edges.length || edges.some((e, i) => e.chunk !== plan.edges[i]))
            fail("INTEGRITY_ERROR");
    } else {
        // Only a T2 parent may recurse, and only into T1. Check before
        // following a single additional edge, including a self-reference.
        plan = aggregate(
            db,
            scope,
            edges.map((e) => {
                if (e.chunk !== null || !idOk(e.child)) fail("INTEGRITY_ERROR");
                return e.child;
            }),
            receipt.sourceRevision,
        );
    }
    if (id !== summaryKey(scope, plan, receipt)) fail("INTEGRITY_ERROR");
    const projection = project(plan, picks);
    if (projection.picks !== picks) fail("INTEGRITY_ERROR");
    return { receipt, plan, entries: projection.entries };
}

export function checkSummaries(db: SqliteDatabase, scope: Membership) {
    const rev = revision(db, scope);
    const rows = db.prepare("SELECT id FROM bc2_summary LIMIT 257").all() as { id: string }[];
    if (rows.length > 256) fail("INTEGRITY_ERROR");
    for (const { id } of rows) if (!readSummary(db, scope, id, rev)) fail("INTEGRITY_ERROR");
}

// Only immutable derived artifacts. The source revision never advances
// here. Rebuild the input key under the writer lock; no host calls inside.
export function commitSummary(db: SqliteDatabase, scope: Membership, plan: Manifest, receipt: Receipt, picks: string) {
    return db.transaction(() => {
        const {
            id,
            generation,
            sourceRevision: rev,
            modelId,
            promptVersion,
            tokenizer,
            createdAt,
            inputTokens,
            outputTokens,
        } = receipt;
        if (revision(db, scope) !== rev) fail("STALE_REVISION");
        if (version(db) < 4) addSummaries(db);
        const current =
            generation === 1
                ? leaf(
                      db,
                      scope,
                      plan.sources.map((s) => s.originRef),
                  )
                : aggregate(db, scope, plan.edges, rev);
        if (summaryKey(scope, current, receipt) !== id) fail("INTEGRITY_ERROR");
        if (project(current, picks).picks !== picks) fail("INTEGRITY_ERROR");
        const prior = readSummary(db, scope, id, rev);
        if (prior) return prior.receipt;
        if ((db.prepare("SELECT count(*) AS n FROM bc2_summary").get() as { n: number }).n >= 256)
            fail("BUDGET_EXCEEDED");
        const args = [scope.scopeId, scope.sessionId, id];
        if (
            db
                .prepare("INSERT INTO bc2_summary VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
                .run(
                    ...args,
                    generation,
                    rev,
                    modelId,
                    promptVersion,
                    tokenizer,
                    createdAt,
                    inputTokens,
                    outputTokens,
                    picks,
                    checksum(receipt, picks),
                ).changes !== 1
        )
            fail("INTEGRITY_ERROR");
        const insert = db.prepare("INSERT INTO bc2_summary_child VALUES(?,?,?,?,?,?)");
        for (const [i, edge] of current.edges.entries()) {
            if (insert.run(...args, i, generation === 2 ? edge : null, generation === 1 ? edge : null).changes !== 1)
                fail("INTEGRITY_ERROR");
        }
        const stored = readSummary(db, scope, id, rev);
        if (!stored || checksum(stored.receipt, picks) !== checksum(receipt, picks)) fail("INTEGRITY_ERROR");
        return stored.receipt;
    });
}
