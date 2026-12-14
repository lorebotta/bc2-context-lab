import test from "node:test";
import assert from "node:assert/strict";
import { openContextIndex } from "../src/bc2/retrieval/hybrid-search.js";
function success<T>(r: { ok: true; value: T } | { ok: false; code: string }): T {
    if (!r.ok) assert.fail(r.code);
    return r.value;
}
function fixture() {
    const grant = { principalId: "p", scopeId: "a", sessionId: "s", version: 1 };
    const acl = { deny: "", calls: 0 };
    const sources = ["client state machine", "credential verification", "database transaction"];
    const host = {
        authorize(action: string) {
            return action === acl.deny ? null : grant;
        },
        async readSource(s: typeof grant, originRef: string) {
            const seq = Number(originRef.slice(1));
            return {
                ...s,
                originRef,
                seq,
                occurredAt: seq,
                visibility: "indexable" as const,
                bytes: Buffer.from(sources[seq - 1]),
            };
        },
        localEmbedding: {
            modelId: "fixture",
            revision: "v1",
            preprocess: "raw",
            dimension: 3,
            minCosine: 0.88,
            async embed(texts: readonly string[], signal: AbortSignal): Promise<readonly Float32Array[]> {
                acl.calls++;
                assert.ok(signal instanceof AbortSignal);
                return texts.map(
                    (text) =>
                        new Float32Array(
                            text.includes("credential") || text.includes("identità")
                                ? [0, 5, 0]
                                : text.includes("database")
                                  ? [0, 0, -1]
                                  : text.includes("client")
                                    ? [4, 0, 0]
                                    : [1, 1, 1],
                        ),
                );
            },
        },
    };
    return { grant, host, sources, acl };
}
const query = { query: "controllo identità", mode: "adaptive" as const };
test("local cosine channel is explicit, unit-normalized, abstains below threshold and verifies source bytes", async (t) => {
    const { host, acl, sources } = fixture();
    const idx = openContextIndex(host);
    t.after(() => idx.close());
    for (let i = 1; i <= 3; i++) success(await idx.ingest({ originRef: "m" + i }));
    assert.equal(acl.calls, 0);
    for (let i = 1; i <= 3; i++) assert.equal(success(await idx.vectorize({ originRef: "m" + i })).indexed, 1);
    assert.equal(acl.calls, 3);
    assert.deepEqual(await idx.search({ query: query.query }), { ok: false, code: "NO_MATCH", retryable: false });
    assert.equal(acl.calls, 3);
    const [hit] = success(await idx.search(query));
    assert.equal(Buffer.from(success(await idx.load({ ref: hit.ref })).bytes).toString(), sources[1]);
    assert.equal(acl.calls, 4);
    assert.equal((await idx.search({ ...query, query: "unrelated" })).ok, false);
    assert.equal((await idx.search({ ...query, query: "client::state" })).ok, false);
    assert.equal(acl.calls, 5);
    sources[1] = "changed";
    assert.deepEqual(await idx.search(query), { ok: false, code: "INTEGRITY_ERROR", retryable: false });
});
test("embedding batches reject wrong cardinality, dimensions, zero, non-finite, overflow and mutated subscription", async (t) => {
    const { host, grant } = fixture();
    let vectors: Float32Array[] = [];
    host.localEmbedding.embed = async () => vectors;
    const index = openContextIndex(host);
    t.after(() => index.close());
    const event = { originRef: "m1" };
    success(await index.ingest(event));
    for (const values of [
        [],
        [[1, 2]],
        [
            [1, 0, 0],
            [1, 0, 0],
        ],
        [[0, 0, 0]],
        [[Infinity, 0, 0]],
        [[1, NaN, 0]],
        [[1e90, 0, 0]],
    ]) {
        vectors = values.map((v) => Float32Array.from(v));
        assert.deepEqual(await index.vectorize(event), { ok: false, code: "INDEX_DEGRADED", retryable: true });
    }
    grant.version++;
    assert.deepEqual(await index.vectorize(event), { ok: false, code: "SCOPE_DENIED", retryable: false });
});
test("local embedding revocation after scheduling is terminal, no speculative vectors", async (t) => {
    const { host, acl } = fixture();
    let calls = 0;
    host.localEmbedding.embed = async () => {
        calls++;
        acl.deny = "embed";
        return [new Float32Array([1, 0, 0])];
    };
    const idx = openContextIndex(host);
    t.after(() => idx.close());
    const event = { originRef: "m1" };
    success(await idx.ingest(event));
    acl.deny = "embed";
    assert.equal((await idx.vectorize(event)).ok, false);
    assert.equal(calls, 0);
    acl.deny = "";
    assert.deepEqual(await idx.vectorize(event), { ok: false, code: "SCOPE_DENIED", retryable: false });
    assert.equal(calls, 1);
    acl.deny = "";
    assert.equal((await idx.search(query)).ok, false);
    assert.equal(calls, 1);
});
test("busy and non-responsive model: two live calls even when ignored, deadline falls back to lexical", async (t) => {
    const { host } = fixture();
    let calls = 0,
        stuck = false;
    host.localEmbedding.embed = async () => {
        calls++;
        if (stuck) return new Promise(() => {});
        return [new Float32Array([1, 0, 0])];
    };
    const idx = openContextIndex(host);
    t.after(() => idx.close());
    const event = { originRef: "m1" };
    success(await idx.ingest(event));
    success(await idx.vectorize(event));
    stuck = true;
    const started = performance.now();
    const results = await Promise.all(Array.from({ length: 3 }, () => idx.search({ ...query, query: "client" })));
    for (const result of results) {
        assert.equal(success(result).length, 1);
        assert.ok("degraded" in result);
        assert.deepEqual(result.degraded, ["INDEX_DEGRADED"]);
    }
    assert.equal(calls, 3);
    assert.ok(performance.now() - started < 1800);
});
test("vector staging outside the transaction cannot publish after a competing append or source mutation", async (t) => {
    const { host, sources } = fixture();
    const idx = openContextIndex({
        ...host,
        localEmbedding: {
            ...host.localEmbedding,
            async embed() {
                if (sources[0] === "client state machine") sources[0] = "tampered";
                return [new Float32Array([1, 0, 0])];
            },
        },
    });
    t.after(() => idx.close());
    success(await idx.ingest({ originRef: "m1" }));
    assert.deepEqual(await idx.vectorize({ originRef: "m1" }), {
        ok: false,
        code: "INTEGRITY_ERROR",
        retryable: false,
    });
});
test("a concurrent source change or abort while encoding blocks publication", async (t) => {
    for (const abort of [true, false]) {
        const { host } = fixture();
        const control = new AbortController();
        let release!: () => void;
        const started = new Promise<void>((resolve) => {
            release = resolve;
        });
        let resume!: () => void;
        const pause = new Promise<void>((resolve) => {
            resume = resolve;
        });
        host.localEmbedding.embed = async () => {
            release();
            await pause;
            return [new Float32Array([1, 0, 0])];
        };
        const idx = openContextIndex(host);
        t.after(() => idx.close());
        success(await idx.ingest({ originRef: "m1" }));
        const task = idx.vectorize({ originRef: "m1" }, control.signal);
        await started;
        if (abort) control.abort();
        else success(await idx.ingest({ originRef: "m2" }));
        resume();
        assert.deepEqual(
            await task,
            abort
                ? { ok: false, code: "CANCELLED", retryable: false }
                : { ok: false, code: "STALE_REVISION", retryable: true },
        );
        const fallback = await idx.search({ ...query, query: "client" });
        assert.equal(success(fallback).length, 1);
        assert.ok("degraded" in fallback);
    }
});
test("semantic search stops before further source reads if embed access vanishes during an earlier read", async (t) => {
    const { host, acl } = fixture();
    let reads = 0,
        searching = false;
    const idx = openContextIndex({
        ...host,
        localEmbedding: {
            ...host.localEmbedding,
            async embed(texts) {
                return texts.map(() => new Float32Array([1, 0, 0]));
            },
        },
        async readSource(s, ref, signal) {
            if (searching) {
                reads++;
                acl.deny = "embed";
            }
            return host.readSource(s, ref);
        },
    });
    t.after(() => idx.close());
    for (const originRef of ["m1", "m2"]) {
        success(await idx.ingest({ originRef }));
        success(await idx.vectorize({ originRef }));
    }
    searching = true;
    assert.deepEqual(await idx.search(query), { ok: false, code: "SCOPE_DENIED", retryable: false });
    assert.equal(reads, 1);
});

test("identical multi-chunk vectors are idempotent and a conflicting vector batch is rejected as a unit", async (t) => {
    const { host, sources } = fixture();
    sources[0] = "abc ".repeat(1200);
    const batch: number[] = [];
    let change = false;
    host.localEmbedding.embed = async (texts) => {
        batch.push(texts.length);
        return texts.map((_, i) => new Float32Array(change && i === 1 ? [1, 0, 0] : [0, 1, 0]));
    };
    const idx = openContextIndex(host);
    t.after(() => idx.close());
    const event = { originRef: "m1" };
    success(await idx.ingest(event));
    assert.equal(success(await idx.vectorize(event)).indexed, 2);
    assert.equal(success(await idx.vectorize(event)).indexed, 0);
    change = true;
    assert.deepEqual(await idx.vectorize(event), { ok: false, code: "INTEGRITY_ERROR", retryable: false });
    assert.deepEqual(batch, [2, 2, 2]);
    assert.equal(success(await idx.search(query)).length, 2);
});
test("one quota scan per private writer covers insertions, idempotent retries and late SQL rollback", async () => {
    const { openSqliteDatabase } = await import("../src/storage/driver.js");
    const { initialize, verified, append, sourceChunks } = await import("../src/bc2/memory/episodic.js");
    const { storeVectors } = await import("../src/bc2/retrieval/vector-index.js");
    const { db } = openSqliteDatabase(":memory:");
    const original = db.prepare.bind(db);
    let scans = 0;
    db.prepare = (sql: string) => {
        if (sql.includes("sum(length(vector))")) scans++;
        return original(sql);
    };
    const { host, grant } = fixture();
    try {
        initialize(db, grant);
        const values = [Float32Array.of(1, 0, 0)];
        for (let i = 1; i <= 128; i++) {
            const originRef = "m" + i;
            const item = verified(grant, originRef, {
                ...grant,
                originRef,
                seq: i,
                occurredAt: i,
                visibility: "indexable",
                bytes: Buffer.from("entry " + i),
            });
            append(db, grant, item, i - 1);
            const rows = sourceChunks(db, grant, originRef);
            if (i === 2) {
                db.exec(
                    "CREATE TRIGGER reject_vector BEFORE INSERT ON bc2_embedding BEGIN SELECT RAISE(ABORT,'quota rollback'); END",
                );
                assert.throws(() => storeVectors(db, grant, host.localEmbedding, rows, values));
                db.exec("DROP TRIGGER reject_vector");
            }
            assert.deepEqual(storeVectors(db, grant, host.localEmbedding, rows, values), { indexed: 1 });
            assert.deepEqual(storeVectors(db, grant, host.localEmbedding, rows, values), { indexed: 0 });
        }
        assert.equal(scans, 1);
    } finally {
        db.close();
    }
});
test("repeat scans reuse one verified session matrix and a committed change or deletion evicts it", async () => {
    const { openSqliteDatabase } = await import("../src/storage/driver.js");
    const { initialize, verified, append, sourceChunks, purge, preview } =
        await import("../src/bc2/memory/episodic.js");
    const { storeVectors, vectorRanks, invalidateVectors } = await import("../src/bc2/retrieval/vector-index.js");
    const { db } = openSqliteDatabase(":memory:");
    const original = db.prepare.bind(db);
    let scans = 0;
    db.prepare = (sql: string) => {
        if (sql.includes("FROM bc2_embedding") && sql.includes("vector,checksum")) scans++;
        return original(sql);
    };
    const { host, grant } = fixture();
    try {
        initialize(db, grant);
        const v = Float32Array.of(1, 0, 0);
        const rank = () => vectorRanks(db, grant, host.localEmbedding, v, () => {});
        for (let i = 1; i <= 2; i++) {
            const originRef = "m" + i;
            const item = verified(grant, originRef, {
                ...grant,
                originRef,
                seq: i,
                occurredAt: i,
                visibility: "indexable",
                bytes: Buffer.from("entry " + i),
            });
            append(db, grant, item, i - 1);
            const rows = sourceChunks(db, grant, originRef);
            storeVectors(db, grant, host.localEmbedding, rows, [v]);
            assert.equal(rank().length, i);
            const sorted = rank();
            assert.deepEqual(sorted, [...sorted].sort());
            assert.equal(scans, i);
        }
        const removed = sourceChunks(db, grant, "m1")[0].ref;
        purge(db, grant, preview(db, grant, "m1"));
        invalidateVectors(db);
        assert.equal(rank().includes(removed), false);
        assert.equal(scans, 3);
    } finally {
        db.close();
    }
});
test("32 MiB vector quota rejects excess atomically without charging failed batches", async () => {
    const { openSqliteDatabase } = await import("../src/storage/driver.js");
    const { initialize, verified, append, sourceChunks } = await import("../src/bc2/memory/episodic.js");
    const { storeVectors } = await import("../src/bc2/retrieval/vector-index.js");
    const { db } = openSqliteDatabase(":memory:");
    const { host, grant } = fixture();
    try {
        initialize(db, grant);
        const v = new Float32Array(2048);
        v[0] = 1;
        const refs: ReturnType<typeof sourceChunks> = [];
        for (let i = 1; i <= 64; i++) {
            const originRef = "m" + i;
            const item = verified(grant, originRef, {
                ...grant,
                originRef,
                seq: i,
                occurredAt: i,
                visibility: "indexable",
                bytes: Buffer.from("entry " + i),
            });
            append(db, grant, item, i - 1);
            refs.push(sourceChunks(db, grant, originRef)[0]);
        }
        const submit = (rev: number, n: number) =>
            storeVectors(
                db,
                grant,
                { ...host.localEmbedding, dimension: 2048, revision: "v" + rev },
                refs.slice(0, n),
                Array(n).fill(v),
            );
        for (let k = 0; k < 63; k++) assert.equal(submit(k, 64).indexed, 64);
        assert.equal(submit(63, 63).indexed, 63);
        assert.throws(() => submit(64, 2), /^Error: BUDGET_EXCEEDED$/);
        assert.equal(submit(64, 1).indexed, 1);
        assert.equal(submit(64, 1).indexed, 0);
        assert.throws(() => submit(65, 1), /^Error: BUDGET_EXCEEDED$/);
        const total = db.prepare("SELECT count(*) AS n,sum(length(vector)) AS bytes FROM bc2_embedding").get() as {
            n: number;
            bytes: number;
        };
        assert.equal(total.n, 4096);
        assert.equal(total.bytes, 33554432);
    } finally {
        db.close();
    }
});

test("ANN sign buckets match a scalar oracle across padding, ties and cancellation", async () => {
    const { signCodes, shortlist } = await import("../src/bc2/retrieval/binary-ann.js");
    const guard = () => {};
    for (const dim of [64, 65, 123, 128, 511, 2048]) {
        const n = 257;
        const q = Float32Array.from({ length: dim }, (_, i) => Math.sin(i) / Math.sqrt(dim));
        const values = Float32Array.from({ length: n * dim }, (_, i) => Math.cos(i * 13.7));
        const codes = signCodes(values, dim, guard);
        assert.equal(codes.length, n * Math.ceil(dim / 8));
        const result = shortlist(codes, q, guard);
        assert.ok(result);
        const bins = [];
        for (let row = 0; row < n; row++) {
            let sum = 0;
            for (let i = 0; i < dim; i++) sum += q[i] * (values[row * dim + i] >= 0 ? 1 : -1);
            bins.push(Math.round(2048 + (sum * 2048) / Math.sqrt(dim)));
        }
        assert.deepEqual([...result.bins], bins);
        assert.equal(result.cut, bins.sort((a, b) => b - a)[Math.ceil(n / 4) - 1]);
        assert.equal(shortlist(codes.fill(0), q, guard), undefined);
        for (const work of [
            (check: () => void) => signCodes(values, dim, check),
            (check: () => void) => shortlist(codes, q, check),
        ]) {
            let calls = 0;
            assert.throws(
                () =>
                    work(() => {
                        if (++calls === 3) throw new Error("cancel");
                    }),
                /cancel/,
            );
            assert.equal(calls, 3);
        }
    }
});

test("generation coverage blocks partially populated semantic results and tracks append and purge", async (t) => {
    const { host, acl } = fixture();
    const index = openContextIndex({ ...host, confirmForget: () => true });
    t.after(() => index.close());
    const m1 = { originRef: "m1" },
        m2 = { originRef: "m2" };
    success(await index.ingest(m1));
    success(await index.ingest(m2));
    success(await index.vectorize(m2));
    const partial = await index.search({ ...query, query: "client" });
    assert.equal(success(partial).length, 1);
    assert.ok("degraded" in partial);
    assert.deepEqual(partial.degraded, ["INDEX_DEGRADED"]);
    assert.deepEqual(await index.search(query), { ok: false, code: "NO_MATCH", retryable: false });
    assert.equal(acl.calls, 1);
    assert.deepEqual(success(index.embeddingStatus()), { revision: 2, chunks: 2, indexed: 1, ready: false });
    success(await index.vectorize(m1));
    assert.equal(success(index.embeddingStatus()).ready, true);
    assert.equal(success(await index.search(query)).length, 1);
    const m3 = { originRef: "m3" };
    success(await index.ingest(m3));
    assert.deepEqual(success(index.embeddingStatus()), { revision: 3, chunks: 3, indexed: 2, ready: false });
    assert.equal((await index.search(query)).ok, false);
    success(index.forget(success(index.previewForget(m3))));
    assert.deepEqual(success(index.embeddingStatus()), { revision: 4, chunks: 2, indexed: 2, ready: true });
    assert.equal(success(await index.search(query)).length, 1);
    acl.deny = "embed";
    assert.deepEqual(index.embeddingStatus(), { ok: false, code: "SCOPE_DENIED", retryable: false });
});
test("generation backfill holds a single lease, retries a hole, and checks consent and revision after encoding", async (t) => {
    const { host, acl } = fixture();
    const encoded: string[] = [];
    let release!: () => void;
    const pause = new Promise<void>((resolve) => {
        release = resolve;
    });
    let begin!: () => void;
    const start = new Promise<void>((resolve) => {
        begin = resolve;
    });
    const embed = host.localEmbedding.embed;
    host.localEmbedding.embed = async (texts, signal) => {
        encoded.push(...texts);
        if (encoded.length === 1) {
            begin();
            await pause;
        }
        return embed(texts, signal);
    };
    const index = openContextIndex(host);
    t.after(() => index.close());
    success(await index.ingest({ originRef: "m1" }));
    const task = index.vectorizeNext();
    await start;
    assert.deepEqual(await index.vectorizeNext(), { ok: false, code: "BUDGET_EXCEEDED", retryable: false });
    success(await index.ingest({ originRef: "m2" }));
    release();
    assert.deepEqual(await task, { ok: false, code: "STALE_REVISION", retryable: true });
    assert.deepEqual(await index.vectorizeNext(AbortSignal.abort()), {
        ok: false,
        code: "CANCELLED",
        retryable: false,
    });
    acl.deny = "index";
    assert.deepEqual(await index.vectorizeNext(), { ok: false, code: "SCOPE_DENIED", retryable: false });
    acl.deny = "";
    assert.deepEqual(success(await index.vectorizeNext()), { indexed: 1, exhausted: false });
    assert.deepEqual(success(await index.vectorizeNext()), { indexed: 1, exhausted: false });
    assert.deepEqual(success(await index.vectorizeNext()), { indexed: 0, exhausted: true });
    assert.deepEqual(encoded, ["client state machine", "client state machine", "credential verification"]);
});

test("generation backfill seeks the committed rowid cursor without sorting a session on each call", async () => {
    const { openSqliteDatabase } = await import("../src/storage/driver.js");
    const { initialize } = await import("../src/bc2/memory/episodic.js");
    const { addVectors, nextMissingSource } = await import("../src/bc2/retrieval/vector-index.js");
    const { db } = openSqliteDatabase(":memory:");
    const { grant, host } = fixture();
    try {
        initialize(db, grant);
        const original = db.prepare.bind(db);
        const plans: string[][] = [];
        db.prepare = (sql: string) => {
            if (sql.includes("AS position")) {
                const params: (string | number)[] = [grant.scopeId, grant.sessionId, 51];
                if (sql.includes("bc2_embedding")) params.push("generation");
                const rows = original("EXPLAIN QUERY PLAN " + sql).all(...params) as { detail: string }[];
                plans.push(rows.map((x) => x.detail));
            }
            return original(sql);
        };
        nextMissingSource(db, grant, host.localEmbedding, 51);
        addVectors(db);
        nextMissingSource(db, grant, host.localEmbedding, 51);
        assert.equal(plans.length, 2);
        for (const plan of plans) {
            assert.doesNotMatch(plan.join(" "), /TEMP B-TREE/);
            assert.match(plan.join(" "), /INTEGER PRIMARY KEY .*rowid>/i);
        }
        assert.match(plans[1].join(" "), /SEARCH e USING .*INDEX/);
    } finally {
        db.close();
    }
});

test("opt-in adaptive prose permits elisions while preserving exact identifiers and quoted strings", async (t) => {
    const { host, acl } = fixture();
    const idx = openContextIndex({ ...host, localElisions: true });
    t.after(() => idx.close());
    success(await idx.ingest({ originRef: "m2" }));
    success(await idx.vectorize({ originRef: "m2" }));
    for (const q of ["come viene verificata l'identità", "come viene verificata l’identità"]) {
        const [hit] = success(await idx.search({ ...query, query: q }));
        assert.equal(
            Buffer.from(success(await idx.load({ ref: hit.ref })).bytes).toString(),
            "credential verification",
        );
    }
    const calls = acl.calls;
    for (const q of [
        "'identità'",
        "parse::l'identità",
        "l'identità.txt",
        "l'identità",
        "foo bar 'identità'",
        "foo bar l'identità --",
    ]) {
        assert.deepEqual(await idx.search({ ...query, query: q }), { ok: false, code: "NO_MATCH", retryable: false });
    }
    assert.equal(acl.calls, calls);
});

const localEmbeddingCache = { maxBytes: 4096, ttlMs: 30000 };
test("M13 cache isolates document and query uses, keeps source checks, and clears on revocation and purge", async (t) => {
    const { host, acl, sources } = fixture();
    sources[2] = sources[1];
    const index = openContextIndex({ ...host, localEmbeddingCache, confirmForget: () => true });
    t.after(() => index.close());
    for (const originRef of ["m1", "m2", "m3"]) success(await index.ingest({ originRef }));
    for (const originRef of ["m1", "m2", "m3"]) success(await index.vectorize({ originRef }));
    assert.equal(acl.calls, 2);
    const same = { ...query, query: sources[1] };
    const expected = success(await index.search(same));
    assert.equal(acl.calls, 3);
    assert.deepEqual(success(await index.search(same)), expected);
    assert.equal(acl.calls, 3);
    const stats = success(index.embeddingStatus()).cache!;
    assert.equal(stats.entries, 3);
    assert.equal(stats.hits, 2);
    assert.equal(stats.misses, 3);
    assert.ok(stats.bytes <= 4096);
    assert.equal(JSON.stringify(stats).includes("credential"), false);
    acl.deny = "cache";
    assert.deepEqual(await index.search(same), { ok: false, code: "SCOPE_DENIED", retryable: false });
    assert.equal(acl.calls, 3);
    acl.deny = "";
    assert.equal(success(index.embeddingStatus()).cache!.entries, 0);
    assert.deepEqual(success(await index.search(same)), expected);
    assert.equal(acl.calls, 4);
    success(index.forget(success(index.previewForget({ originRef: "m3" }))));
    assert.equal(success(index.embeddingStatus()).cache!.entries, 0);
    success(await index.search(same));
    assert.equal(acl.calls, 5);
    sources[1] += " tamper";
    assert.deepEqual(await index.search(same), { ok: false, code: "INTEGRITY_ERROR", retryable: false });
    assert.equal(acl.calls, 5);
    assert.equal(success(index.embeddingStatus()).cache!.entries, 0);
});
test("M13 validates explicit size and TTL limits and isolates handles", async (t) => {
    const { host, acl } = fixture();
    for (const settings of [
        { maxBytes: 0, ttlMs: 1 },
        { maxBytes: 2 ** 20 + 1, ttlMs: 10 },
        { maxBytes: 256, ttlMs: 60001 },
        { maxBytes: 256, ttlMs: NaN },
    ]) {
        assert.throws(() => openContextIndex({ ...host, localEmbeddingCache: settings }), /SCOPE_DENIED/);
    }
    for (let i = 1; i <= 2; i++) {
        const index = openContextIndex({ ...host, localEmbeddingCache });
        t.after(() => index.close());
        const event = { originRef: "m1" };
        success(await index.ingest(event));
        success(await index.vectorize(event));
        success(await index.vectorize(event));
        assert.equal(acl.calls, i);
    }
});
test("M13 LRU evicts by bytes, touches on read, expires without extending the TTL", async (t) => {
    const { host, acl } = fixture();
    const index = openContextIndex({ ...host, localEmbeddingCache: { maxBytes: 152, ttlMs: 400 } });
    t.after(() => index.close());
    const event = { originRef: "m2" };
    success(await index.ingest(event));
    success(await index.vectorize(event));
    const lookup = (i: number) => index.search({ ...query, query: "identità " + i }).then(success);
    for (const i of [1, 2, 1, 3, 1]) await lookup(i);
    assert.equal(acl.calls, 4);
    const stats = success(index.embeddingStatus()).cache!;
    assert.deepEqual([stats.bytes, stats.entries, stats.evictions], [152, 2, 2]);
    await lookup(2);
    assert.equal(acl.calls, 5);
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(success(index.embeddingStatus()).cache!.entries, 0);
    await lookup(2);
    assert.equal(acl.calls, 6);
});
test("M13 invalidates pending writes on transient grant loss without leaking across successful requests", async (t) => {
    const { host, acl } = fixture();
    const original = host.localEmbedding.embed;
    let revoke = false;
    host.localEmbedding.embed = async (texts, signal) => {
        if (revoke) {
            acl.deny = "status";
            assert.equal(index.embeddingStatus().ok, false);
            acl.deny = "";
        }
        return original(texts, signal);
    };
    const index = openContextIndex({ ...host, localEmbeddingCache });
    t.after(() => index.close());
    const event = { originRef: "m2" };
    success(await index.ingest(event));
    success(await index.vectorize(event));
    revoke = true;
    success(await index.search(query));
    assert.equal(success(index.embeddingStatus()).cache!.entries, 0);
    revoke = false;
    success(await index.search(query));
    success(await index.search(query));
    assert.equal(acl.calls, 3);
});
test("M13 charges no unvalidated vectors on cancelled and failed batches", async (t) => {
    const { host, acl } = fixture();
    const controller = new AbortController();
    const original = host.localEmbedding.embed;
    let attempt = 0;
    host.localEmbedding.embed = async (texts, signal) => {
        attempt++;
        if (attempt === 1) return [new Float32Array([NaN, 0, 1])];
        if (attempt === 2) controller.abort();
        return original(texts, signal);
    };
    const index = openContextIndex({ ...host, localEmbeddingCache });
    t.after(() => index.close());
    const event = { originRef: "m2" };
    success(await index.ingest(event));
    assert.equal((await index.vectorize(event)).ok, false);
    assert.equal((await index.vectorize(event, controller.signal)).ok, false);
    assert.equal(success(index.embeddingStatus()).cache!.entries, 0);
    success(await index.vectorize(event));
    success(await index.vectorize(event));
    assert.equal(attempt, 3);
    assert.equal(acl.calls, 2);
});

test("M13 partial hits reconstruct ordered duplicate batches, protect vector ownership and retain every source check", async (t) => {
    const { host, sources } = fixture();
    const a = "a".repeat(4096),
        b = "b".repeat(4096),
        c = "c".repeat(4096);
    sources[0] = a + a + b;
    sources[1] = b + c + a;
    const seen: string[][] = [];
    const vector = new Float32Array([1, 0, 0]);
    host.localEmbedding.embed = async (texts) => {
        seen.push([...texts]);
        return texts.map((text) =>
            text === a || text === "first"
                ? vector
                : text === b
                  ? new Float32Array([0, 1, 0])
                  : new Float32Array([0, 0, 1]),
        );
    };
    const index = openContextIndex({ ...host, localEmbeddingCache, localConsolidation: "exact" });
    t.after(() => index.close());
    for (const originRef of ["m1", "m2"]) {
        success(await index.ingest({ originRef }));
        assert.equal(success(await index.vectorize({ originRef })).indexed, 3);
        vector.fill(0);
    }
    assert.deepEqual(seen, [[a, b], [c]]);
    vector[0] = 1;
    const found = success(await index.search({ ...query, query: "first" }));
    vector.fill(0);
    assert.equal(found.length, 3);
    for (const { ref } of found) assert.equal(Buffer.from(success(await index.load({ ref })).bytes).toString(), a);
    assert.deepEqual(success(await index.search({ ...query, query: "first" })), found);
    assert.equal(seen.length, 3);
});
test("M13 skips a cache smaller than one entry and enforces the 256-entry ceiling", async (t) => {
    for (const maxBytes of [75, 1048576]) {
        const { host, acl } = fixture();
        const index = openContextIndex({ ...host, localEmbeddingCache: { ...localEmbeddingCache, maxBytes } });
        t.after(() => index.close());
        const event = { originRef: "m2" };
        success(await index.ingest(event));
        success(await index.vectorize(event));
        const n = maxBytes === 75 ? 2 : 260;
        for (let i = 0; i < n; i++) success(await index.search({ ...query, query: "identità " + i }));
        success(await index.search({ ...query, query: "identità " + (n - 1) }));
        const stats = success(index.embeddingStatus()).cache!;
        assert.equal(stats.entries, maxBytes === 75 ? 0 : 256);
        assert.equal(acl.calls, maxBytes === 75 ? 4 : 261);
        assert.ok(stats.bytes <= maxBytes);
    }
});
test("M13 no retained result from a query racing source deletion", async (t) => {
    const { host } = fixture();
    let resolve!: () => void;
    const started = new Promise<void>((r) => {
        resolve = r;
    });
    let finish!: () => void;
    const wait = new Promise<void>((r) => {
        finish = r;
    });
    const original = host.localEmbedding.embed;
    host.localEmbedding.embed = async (texts, signal) => {
        if (texts[0] === query.query) {
            resolve();
            await wait;
        }
        return original(texts, signal);
    };
    const index = openContextIndex({ ...host, localEmbeddingCache, confirmForget: () => true });
    t.after(() => index.close());
    const event = { originRef: "m2" };
    success(await index.ingest(event));
    success(await index.vectorize(event));
    const pending = index.search(query);
    await started;
    success(index.forget(success(index.previewForget(event))));
    finish();
    assert.deepEqual(await pending, { ok: false, code: "STALE_REVISION", retryable: true });
    assert.equal(success(index.embeddingStatus()).cache!.entries, 0);
});
