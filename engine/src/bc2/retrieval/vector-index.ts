import { signCodes, shortlist } from "./binary-ann.js";
import type { inferencePool } from "./inference-pool.js";
import { createHash } from "node:crypto";
import { type SqliteDatabase } from "../../storage/driver.js";
import { addTombstones } from "../memory/episodic.js";
import { opaque, fail, type Membership } from "../security/scope-isolation.js";

export interface LocalEmbedding {
    readonly search?: "exact" | "binary";
    readonly modelId: string;
    readonly revision: string;
    readonly preprocess: string;
    readonly dimension: number;
    readonly minCosine: number;
    embed(texts: readonly string[], signal: AbortSignal, scope: Membership): Promise<readonly Float32Array[]>;
}
type Model = Omit<LocalEmbedding, "embed">;
type Identity = Omit<Model, "minCosine" | "search">;
const limitBytes = 32 * 1024 * 1024;
const batchLimit = 64;
function generation(m: Identity) {
    return createHash("sha256")
        .update(JSON.stringify([1, m.modelId, m.revision, m.preprocess, m.dimension]))
        .digest("hex");
}
function valid(m: Identity) {
    return (
        opaque(m.modelId) &&
        opaque(m.revision) &&
        opaque(m.preprocess) &&
        Number.isInteger(m.dimension) &&
        m.dimension >= 1 &&
        m.dimension <= 2048
    );
}
function norm(values: Float32Array) {
    let sum = 0;
    for (const x of values) sum += x * x;
    return Math.sqrt(sum);
}
function unit(vector: Float32Array, dim: number) {
    if (!(vector instanceof Float32Array) || vector.length !== dim) fail("INDEX_DEGRADED");
    const copy = new Float32Array(vector);
    const length = norm(copy);
    if (!Number.isFinite(length) || length === 0) fail("INDEX_DEGRADED");
    for (let i = 0; i < dim; i++) copy[i] /= length;
    return copy;
}

// A slot is tied to the actual host promise. A timeout does not free an
// uncooperative model to accumulate an unbounded queue of orphaned work.
export function localEncoder(
    config: LocalEmbedding | undefined,
    scope: Membership,
    invoke: ReturnType<typeof inferencePool>,
) {
    if (config === undefined) return undefined;
    const { modelId, revision, preprocess, dimension, minCosine, search = "exact" } = config;
    const model = { modelId, revision, preprocess, dimension, minCosine, search };
    if (
        !valid(model) ||
        (search !== "exact" && search !== "binary") ||
        !Number.isFinite(minCosine) ||
        minCosine <= 0 ||
        minCosine > 1 ||
        typeof config.embed !== "function"
    )
        fail("SCOPE_DENIED");
    const embed = config.embed.bind(config);
    return {
        model,
        async encode(texts: string[], signal: AbortSignal): Promise<Float32Array[]> {
            if (
                !texts.length ||
                texts.length > batchLimit ||
                texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0) > 65536
            )
                fail("BUDGET_EXCEEDED");
            const result = await invoke(signal, (active) => embed(Object.freeze(texts), active, scope));
            if (!Array.isArray(result) || result.length !== texts.length) fail("INDEX_DEGRADED");
            return texts.map((_, i) => unit(result[i], dimension));
        },
    };
}

function version(db: SqliteDatabase) {
    return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
}
export function addVectors(db: SqliteDatabase) {
    if (version(db) === 1) addTombstones(db);
    db.exec(`CREATE UNIQUE INDEX bc2_chunk_digest ON bc2_chunk(scope_id,session_id,id,sha256);
 CREATE TABLE bc2_embedding(scope_id TEXT NOT NULL, session_id TEXT NOT NULL, generation TEXT NOT NULL,
 chunk_id TEXT NOT NULL, input_hash TEXT NOT NULL, model_id TEXT NOT NULL, revision TEXT NOT NULL,
 preprocess TEXT NOT NULL, dim INTEGER NOT NULL CHECK(dim BETWEEN 1 AND 2048),
 vector BLOB NOT NULL CHECK(length(vector)=4*dim), checksum TEXT NOT NULL CHECK(length(checksum)=64),
 PRIMARY KEY(scope_id,session_id,generation,chunk_id),
 FOREIGN KEY(scope_id,session_id,chunk_id,input_hash) REFERENCES bc2_chunk(scope_id,session_id,id,sha256) ON DELETE CASCADE) STRICT;
 CREATE INDEX bc2_embedding_source ON bc2_embedding(scope_id,session_id,chunk_id,input_hash);
 PRAGMA user_version=3;`);
}
// The only writer inserts a vector once per (generation, chunk) and
// SQLite enforces a composite FK to the same immutable source digest.
// Counts are therefore sufficient after open-time integrity checks.
interface Coverage {
    revision: number;
    chunks: number;
    indexed: number;
    ready: boolean;
}
const coverage = new WeakMap<SqliteDatabase, { scope: Membership; key: string; value: Coverage }>();
export function vectorCoverage(db: SqliteDatabase, scope: Membership, model: Model, revision: number) {
    const key = generation(model);
    const cached = coverage.get(db);
    if (cached?.scope === scope && cached.key === key && cached.value.revision === revision) return cached.value;
    const ids = [scope.scopeId, scope.sessionId];
    const { chunks } = db
        .prepare("SELECT count(*) AS chunks FROM bc2_chunk WHERE scope_id=? AND session_id=?")
        .get(...ids) as { chunks: number };
    const { indexed } =
        version(db) >= 3
            ? (db
                  .prepare(
                      "SELECT count(*) AS indexed FROM bc2_embedding WHERE scope_id=? AND session_id=? AND generation=?",
                  )
                  .get(...ids, key) as { indexed: number })
            : { indexed: 0 };
    if (indexed > chunks) fail("INTEGRITY_ERROR");
    const value = Object.freeze({ revision, chunks, indexed, ready: chunks > 0 && indexed === chunks });
    coverage.set(db, { scope, key, value });
    return value;
}

// A resume hint only. Revisit the first gap until its entire event has
// committed. A changed source revision (including purge) restarts the scan.
export function nextMissingSource(db: SqliteDatabase, scope: Membership, model: Model, from: number) {
    const indexed = version(db) >= 3;
    const absent = indexed
        ? ` AND NOT EXISTS (
     SELECT 1 FROM bc2_embedding e WHERE e.scope_id=c.scope_id AND e.session_id=c.session_id
     AND e.generation=? AND e.chunk_id=c.id)`
        : "";
    // bc2_origin sorts by origin_ref and would sort the whole remaining
    // session at each step. Seek directly in the rowid B-tree instead.
    return db
        .prepare(
            `SELECT c.rowid AS position,c.origin_ref AS originRef FROM bc2_chunk c NOT INDEXED
      WHERE c.scope_id=? AND c.session_id=? AND c.rowid>=?${absent} ORDER BY c.rowid LIMIT 1`,
        )
        .get(scope.scopeId, scope.sessionId, from, ...(indexed ? [generation(model)] : [])) as
        { position: number; originRef: string } | undefined;
}
function checksum(ref: string, input: string, key: string, bytes: Uint8Array) {
    return createHash("sha256")
        .update(JSON.stringify([ref, input, key]))
        .update(bytes)
        .digest("hex");
}
// Only the private connection owns this table. Publish counts after
// commit, never from a transaction that could still roll back.
const usage = new WeakMap<SqliteDatabase, { n: number; bytes: number }>();
export function invalidateVectors(db: SqliteDatabase) {
    usage.delete(db);
    coverage.delete(db);
    matrices.delete(db);
}
function quota(db: SqliteDatabase) {
    const { n, bytes } = db
        .prepare("SELECT count(*) AS n,coalesce(sum(length(vector)),0) AS bytes FROM bc2_embedding")
        .get() as { n: number; bytes: number };
    if (n > 10000 || bytes > limitBytes) fail("BUDGET_EXCEEDED");
    return { n, bytes };
}
export function storeVectors(
    db: SqliteDatabase,
    scope: Membership,
    model: Model,
    refs: { ref: string; sha256: string }[],
    vectors: Float32Array[],
) {
    if (refs.length !== vectors.length || !vectors.length || vectors.length > batchLimit) fail("INTEGRITY_ERROR");
    const { indexed, next } = db.transaction(() => {
        if (version(db) < 3) addVectors(db);
        const initial = usage.get(db) ?? quota(db);
        const key = generation(model);
        const insert = db.prepare(
            "INSERT INTO bc2_embedding VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scope_id,session_id,generation,chunk_id) DO NOTHING",
        );
        const existing = db.prepare(
            "SELECT checksum FROM bc2_embedding WHERE scope_id=? AND session_id=? AND generation=? AND chunk_id=?",
        );
        let indexed = 0;
        for (const [i, row] of refs.entries()) {
            const bytes = Buffer.alloc(4 * model.dimension);
            for (let j = 0; j < model.dimension; j++) bytes.writeFloatLE(vectors[i][j], 4 * j);
            const sha = checksum(row.ref, row.sha256, key, bytes);
            const args = [scope.scopeId, scope.sessionId, key, row.ref];
            const result = insert.run(
                ...args,
                row.sha256,
                model.modelId,
                model.revision,
                model.preprocess,
                model.dimension,
                bytes,
                sha,
            );
            if (result.changes === 1) indexed++;
            else if (result.changes !== 0 || (existing.get(...args) as { checksum: string } | undefined)?.checksum !== sha)
                fail("INTEGRITY_ERROR");
        }
        const next = { n: initial.n + indexed, bytes: initial.bytes + indexed * model.dimension * 4 };
        if (next.n > 10000 || next.bytes > limitBytes) fail("BUDGET_EXCEEDED");
        return { indexed, next };
    });
    usage.set(db, next);
    if (indexed) {
        matrices.delete(db);
        coverage.delete(db);
    }
    return { indexed };
}
type Stored = {
    ref: string;
    input: string;
    generation: string;
    modelId: string;
    revision: string;
    preprocess: string;
    dimension: number;
    vector: Uint8Array;
    checksum: string;
};
function decode(row: Stored) {
    if (
        !valid(row) ||
        generation(row) !== row.generation ||
        !(row.vector instanceof Uint8Array) ||
        row.vector.byteLength !== 4 * row.dimension ||
        checksum(row.ref, row.input, row.generation, row.vector) !== row.checksum
    )
        fail("INTEGRITY_ERROR");
    const data = new DataView(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength);
    const result = new Float32Array(row.dimension);
    for (let i = 0; i < result.length; i++) result[i] = data.getFloat32(4 * i, true);
    if (!(Math.abs(norm(result) - 1) < 1e-5)) fail("INTEGRITY_ERROR");
    return result;
}
const selection = `SELECT chunk_id AS ref,input_hash AS input,generation,model_id AS modelId,revision,preprocess,dim AS dimension,vector,checksum
 FROM bc2_embedding WHERE scope_id=? AND session_id=?`;
export function checkVectors(db: SqliteDatabase, scope: Membership) {
    quota(db);
    const rows = db.prepare(selection + " LIMIT 10001").all(scope.scopeId, scope.sessionId) as Stored[];
    for (const row of rows) decode(row);
}
// A single generation per exclusive handle. The scope object itself
// includes pinned principal and grant version, never a caller-provided id.
interface Matrix {
    scope: Membership;
    key: string;
    refs: string[];
    values: Float32Array;
    codes?: Uint8Array;
}
const matrices = new WeakMap<SqliteDatabase, Matrix>();
function matrixFor(db: SqliteDatabase, scope: Membership, model: Model, guard: () => void) {
    const key = generation(model);
    const cached = matrices.get(db);
    if (cached?.scope === scope && cached.key === key) return cached;
    matrices.delete(db);
    const rows = db
        .prepare(selection + " AND generation=? LIMIT 10001")
        .all(scope.scopeId, scope.sessionId, key) as Stored[];
    if (rows.length > 10000 || rows.length * model.dimension * 4 > limitBytes) fail("INTEGRITY_ERROR");
    const values = new Float32Array(rows.length * model.dimension);
    const refs: string[] = [];
    for (let i = 0; i < rows.length; i++) {
        if (i % 64 === 0) guard();
        values.set(decode(rows[i]), i * model.dimension);
        refs.push(rows[i].ref);
    }
    guard();
    const result: Matrix = { scope, key, refs, values };
    matrices.set(db, result);
    return result;
}
export function vectorRanks(
    db: SqliteDatabase,
    scope: Membership,
    model: Model,
    query: Float32Array,
    guard: () => void,
    markIncomplete?: () => void,
) {
    if (query.length !== model.dimension) fail("INTEGRITY_ERROR");
    const matrix = matrixFor(db, scope, model, guard);
    const { refs, values } = matrix;
    const subset =
        model.search === "binary" && refs.length >= 1024 && model.dimension >= 64
            ? shortlist((matrix.codes ??= signCodes(values, model.dimension, guard)), query, guard)
            : undefined;
    const best: { ref: string; score: number }[] = [];
    function scan(remainder: boolean) {
        for (let i = 0; i < refs.length; i++) {
            if (i % 64 === 0) guard();
            if (subset) {
                const excluded = subset.bins[i] < subset.cut;
                if (excluded !== remainder) continue;
            }
            const ref = refs[i],
                offset = i * model.dimension;
            let score = 0;
            for (let j = 0; j < query.length; j++) score += query[j] * values[offset + j];
            if (score < model.minCosine) continue;
            let position = best.length;
            while (
                position > 0 &&
                (score > best[position - 1].score ||
                    (score === best[position - 1].score && ref < best[position - 1].ref))
            )
                position--;
            if (position < 50) {
                best.splice(position, 0, { ref, score });
                if (best.length > 50) best.pop();
            }
        }
    }
    scan(false);
    // Never turn a sparse channel into a false NO_MATCH. If fewer
    // than 50 pass the exact threshold, finish the other rows too.
    if (subset) {
        if (best.length < 50) scan(true);
        else markIncomplete?.();
    }
    return best.map((row) => row.ref);
}
