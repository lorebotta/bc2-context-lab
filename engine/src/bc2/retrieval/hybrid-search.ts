import { literalCache } from "./literal-cache.js";
import { embeddingCache } from "../compression/cache-optimizer.js";
import { localSummaries, type CompactRequest } from "../compression/local-summaries.js";
import { isElidedProse, proximityCandidates, typoCandidates } from "./lexical-fallback.js";
import { readSession } from "../integration/mcp-session.js";
import { packLimits, packEvidence, hostPins, type PackRequest } from "./evidence-pack.js";
import { groupEvents, type RankedHit } from "../memory/consolidation.js";
import { localClaims } from "../memory/claim-groups.js";
import { recallLesson } from "../memory/experience.js";
import { recallProcedure } from "../memory/procedural.js";
import { projectMemory } from "../memory/project.js";
import { aggregateEvents, type AggregateRequest } from "../reasoning/recursive-engine.js";
import { planQueries, type PlanRequest } from "../cognitive/query-planner.js";
import { plannedEvidence } from "../reasoning/evidence-verifier.js";
import { readClaimArchive, retainClaimArchive } from "../memory/claim-archive.js";
import {
    bookmarkReceipt,
    decodeBookmark,
    selection,
    type BookmarkRequest,
    pageRequest,
    readPage,
    textMeter,
    type PageRequest,
} from "./source-page.js";
import { inferencePool } from "./inference-pool.js";
import { localReranker } from "./reranker.js";
import {
    invalidateVectors,
    localEncoder,
    vectorCoverage,
    nextMissingSource,
    vectorRanks,
    storeVectors,
} from "./vector-index.js";
import { fuseRanks, queryIntent } from "./rank-fusion.js";
import { localIndex, snapshot, recover, type Recovery } from "../memory/local-index.js";
import {
    assertPresentable,
    sourceChunks,
    preview,
    purge,
    append,
    candidates,
    literalCandidates,
    verifyHit,
    revision,
    verified,
    verifyChunk,
    verifySpan,
} from "../memory/episodic.js";
import { safeForContext } from "../security/memory-policy.js";
import { isolate, opaque, fail, failure, type ContextHost, type ForgetPreview } from "../security/scope-isolation.js";

type Operation =
    | "experience" | "aggregate" | "plan" | "project" | "procedure" | "retain" | "recall" | "history" | "bookmarks" | "claims" | "render"
    | "summary" | "compact" | "bookmark" | "pack" | "embed" | "search" | "load" | "ingest";
type Read = (ref: string) => Promise<ReturnType<typeof verified>>;
function fields(input: object, allowed: string[]) {
    if (
        !input ||
        typeof input !== "object" ||
        Object.getPrototypeOf(input) !== Object.prototype ||
        Reflect.ownKeys(input).some(
            (k) =>
                typeof k !== "string" ||
                !allowed.includes(k) ||
                !Object.hasOwn(Object.getOwnPropertyDescriptor(input, k)!, "value"),
        )
    )
        fail("SCOPE_DENIED");
}

export function openContextIndex(host: ContextHost, options: { privateDirectory: string } | undefined = undefined) {
    const { scope, check: verifyGrant, read, confirm } = isolate(host);
    if (options !== undefined) {
        fields(options, ["privateDirectory"]);
        if (typeof options.privateDirectory !== "string") fail("SCOPE_DENIED");
        verifyGrant("persist", "index", "load");
    }
    const consolidate = host.localConsolidation === "exact";
    const typos = host.localTypos === true;
    const proximity = host.localProximity === true;
    const elisions = host.localElisions === true;
    const readPins = host.pinnedRefs?.bind(host);
    const claims = localClaims(host.localClaims, scope, readPins);
    const experience = host.localExperience?.bind(host);
    const procedure = host.localProcedure?.bind(host);
    const project = projectMemory(host.localProject, scope, readPins);
    const aggregation = host.localAggregation === true;
    const planning = host.localQueryPlanning === true;
    const requireOutput = host.requireProcedureOutput === true;
    if (host.requireProcedureOutput !== undefined && typeof host.requireProcedureOutput !== "boolean") fail("SCOPE_DENIED");
    const archiveVersion = host.localClaimArchive?.version;
    if (host.localClaimArchive !== undefined && !opaque(archiveVersion)) fail("SCOPE_DENIED");
    const readBudget = host.localEvidenceBudget?.bind(host);
    const localTokenizer = host.localTokenizer;
    const tokenizer = localTokenizer?.revision;
    const meter = textMeter(localTokenizer);
    function evidenceLimits(input: Pick<PackRequest, "maxTokens" | "maxBytes">, rev: number, guard: () => void) {
        const current = readBudget && (() => readBudget(scope, rev));
        const limits = packLimits(input, meter, current, tokenizer);
        guard();
        return limits;
    }
    const invoke = inferencePool();
    const encoder = localEncoder(host.localEmbedding, scope, invoke);
    const literals = literalCache(host.localLiteralCache, scope);
    const memo = embeddingCache(host.localEmbeddingCache, scope, encoder);
    const ranker = localReranker(host.localReranker, scope, invoke);
    const durable = options !== undefined;
    const db = localIndex(scope, options?.privateDirectory);
    function check(...actions: Parameters<typeof verifyGrant>) {
        try {
            verifyGrant(...actions);
            if (memo && actions.includes("embed")) verifyGrant("cache");
        } catch (error) {
            memo?.clear();
            literals?.clear();
            invalidateVectors(db);
            throw error;
        }
    }
    let summaries: ReturnType<typeof localSummaries>;
    try {
        summaries = durable
            ? localSummaries(db, scope, host.localCompaction, meter, tokenizer)
            : undefined;
    } catch {
        db.close();
        fail("SCOPE_DENIED");
    }
    const pending = new Set<AbortController>();
    const toolSignals = new WeakMap<AbortSignal, () => void>();
    let connection: ReturnType<typeof readSession> | undefined;
    let closed = false;
    let exporting = false;
    let candidate: ForgetPreview | undefined;
    let expires = 0;
    function deletionGuard() {
        if (closed) fail("SCOPE_DENIED");
        check("delete", "index");
        if (durable) check("persist");
        if (exporting) fail("BUDGET_EXCEEDED");
    }
    const counters = { searches: 0, loads: 0, ingests: 0, failures: 0 };
    async function run<T>(
        op: Operation,
        signal: AbortSignal | undefined,
        work: (
            rev: number,
            fetch: Read,
            guard: () => void,
            signal: AbortSignal,
            degrade: () => void,
            requireGrant: (action: "embed" | "rerank" | "cache") => void,
            markIncomplete: () => void,
        ) => Promise<T>,
    ) {
        const controller = new AbortController();
        const cancel = () => controller.abort();
        let expired = false;
        const required = new Set<"embed" | "rerank" | "cache">();
        let waiting = false;
        let finished = false;
        const end = performance.now() + 2000;
        function guard() {
            if (closed) fail("SCOPE_DENIED");
            if (expired) fail("BUDGET_EXCEEDED");
            if (signal?.aborted || controller.signal.aborted) fail("CANCELLED");
            if (performance.now() >= end) fail("BUDGET_EXCEEDED");
            if (op === "bookmarks") check("bookmark", "pack", "load");
            else if (op === "plan" || op === "aggregate") {
                if (op === "aggregate") {
                    if (!aggregation || host.localAggregation !== true) fail("SCOPE_DENIED");
                    check("aggregate");
                }
                if (!planning || host.localQueryPlanning !== true) fail("SCOPE_DENIED");
                check("plan", "search", "bookmark", "pack", "load");
            } else if (op === "project") check("project", "repo", "bookmark", "pack", "load");
            else if (op === "experience") check("experience", "bookmark", "pack", "load");
            else if (op === "procedure") {
                if ((host.requireProcedureOutput ?? false) !== requireOutput) fail("SCOPE_DENIED");
                check("procedure", "bookmark", "pack", "load");
            } else if (op === "retain" || op === "recall") {
                if (!durable || !archiveVersion || host.localClaimArchive?.version !== archiveVersion) fail("SCOPE_DENIED");
                check(op, "history", "claims", "consolidate", "load", "bookmark", "pack");
                if (op === "retain") check("index");
            } else if (op === "history") check("history", "claims", "consolidate", "load", "bookmark", "pack");
            else if (op === "claims") check("claims", "consolidate", "load", "bookmark", "pack");
            else if (op === "render") check("render", "compact", "load", "bookmark", "pack");
            else if (op === "summary") check("compact", "load", "bookmark");
            else check(op, "load");
            if (signal && toolSignals.has(signal)) check("mcp");
            if (op === "pack" || op === "bookmarks") check("search");
            if (consolidate && (op === "pack" || op === "bookmarks" || op === "search")) check("consolidate");
            if (op === "compact") check("index", "worker");
            for (const action of required) check(action);
            if (durable) check("persist");
            if (op === "ingest" || op === "embed") check("index");
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            guard();
            if (exporting || pending.size >= 4) fail("BUDGET_EXCEEDED");
            pending.add(controller);
            signal?.addEventListener("abort", cancel, { once: true });
            timer = setTimeout(() => {
                expired = true;
                cancel();
            }, 2000);
            const start = revision(db, scope);
            const fetch: Read = async (ref) => {
                guard();
                // A tombstone can land while an earlier candidate is in flight.
                if (op !== "ingest" && start !== revision(db, scope)) fail("STALE_REVISION");
                if (!opaque(ref)) fail("INTEGRITY_ERROR");
                let onAbort: () => void = () => {};
                const stopped = new Promise<never>((_, reject) => {
                    onAbort = () => reject(new Error("cancelled"));
                    controller.signal.addEventListener("abort", onAbort, { once: true });
                });
                let source;
                try {
                    const original = Promise.resolve(read(scope, ref, controller.signal));
                    // An aborted consumer can leave its reader running. Charge that slot
                    // until the host actually settles, even if it ignores the signal.
                    waiting = true;
                    const release = () => {
                        waiting = false;
                        if (finished) pending.delete(controller);
                    };
                    original.then(release, release);
                    source = await Promise.race([stopped, original]);
                } catch {
                    guard();
                    fail("SOURCE_GONE");
                } finally {
                    controller.signal.removeEventListener("abort", onAbort);
                }
                guard();
                if (op !== "ingest" && start !== revision(db, scope)) fail("STALE_REVISION");
                return verified(scope, ref, source);
            };
            let degraded = false;
            let incomplete = false;
            function validateRead() {
                if (op === "ingest") return;
                guard();
                if (start !== revision(db, scope)) fail("STALE_REVISION");
            }
            if (signal && toolSignals.has(signal)) toolSignals.set(signal, validateRead);
            let value: T;
            try {
                value = await work(
                    start,
                    fetch,
                    guard,
                    controller.signal,
                    () => {
                        degraded = true;
                    },
                    (action) => {
                        required.add(action);
                        guard();
                    },
                    () => {
                        incomplete = true;
                    },
                );
            } catch (error) {
                // Absence is a result about the authorized snapshot too.
                // Work can reject before its first read, yielding to a revocation.
                const { code } = failure(error);
                if (code === "NO_MATCH" || code === "SOURCE_GONE") validateRead();
                throw error;
            }
            validateRead();
            memo?.publish(controller.signal);
            return {
                ok: true as const,
                value,
                ...(incomplete ? { incomplete: true as const } : {}),
                ...(degraded ? { degraded: ["INDEX_DEGRADED"] } : {}),
            };
        } catch (err) {
            counters.failures++;
            const out = failure(err);
            if (out.code !== "NO_MATCH") literals?.clear();
            if (out.code === "INTEGRITY_ERROR" || out.code === "SOURCE_GONE" || out.code === "SCOPE_DENIED") memo?.clear();
            return out;
        } finally {
            memo?.discard(controller.signal);
            clearTimeout(timer);
            signal?.removeEventListener("abort", cancel);
            finished = true;
            if (!waiting) pending.delete(controller);
        }
    }

    async function readSelection(selected: ReturnType<typeof selection>, rev: number, fetch: Read, guard: () => void) {
        guard();
        const [row] = candidates(db, scope, { ref: selected.ref });
        if (!row) fail("SOURCE_GONE");
        const { startByte, endByte } = selected;
        if (startByte < row.startByte || startByte >= row.endByte) fail("SCOPE_DENIED");
        const item = await fetch(row.originRef);
        guard();
        if (revision(db, scope) !== rev) fail("STALE_REVISION");
        const rows = sourceChunks(db, scope, row.originRef);
        const bytes = verifySpan(scope, item, rows, selected);
        return { receipt: bookmarkReceipt(scope, selected, bytes, rev), bytes, item };
    }

    // A tokenizer can yield a valid price while its host retires the
    // underlying event. A matching prefix alone cannot attest to the source.
    async function recheckSource(item: Awaited<ReturnType<Read>>, fetch: Read) {
        const current = await fetch(item.originRef);
        if (current.sha256 !== item.sha256 || current.seq !== item.seq || current.occurredAt !== item.occurredAt)
            fail("INTEGRITY_ERROR");
    }
    let busyBackfill = false;
    let resume: { revision: number; position: number } | undefined;
    async function encodeEvent(originRef: string, rev: number, fetch: Read, guard: () => void, active: AbortSignal) {
        if (!encoder || !opaque(originRef)) fail("SCOPE_DENIED");
        assertPresentable(db, scope, originRef);
        const rows = sourceChunks(db, scope, originRef);
        const item = await fetch(originRef);
        const texts = rows.map((row) => {
            verifyChunk(scope, item, row, rev);
            return row.indexed;
        });
        guard();
        let vectors;
        try {
            vectors = await (memo ? memo.lookup("chunk", texts, active) : encoder.encode(texts, active));
        } catch (error) {
            guard();
            throw error;
        }
        guard();
        // Re-read the immutable source after asynchronous inference. No SQL
        // transaction spans a host callback.
        await recheckSource(item, fetch);
        guard();
        if (rev !== revision(db, scope)) fail("STALE_REVISION");
        return storeVectors(db, scope, encoder.model, rows, vectors);
    }

    async function recheckHits(hits: RankedHit[], rev: number, query: string, fetch: Read) {
        const seen = new Map<string, Awaited<ReturnType<Read>>>();
        for (const hit of hits) {
            for (const row of [hit.row, ...(hit.copies ?? [])]) {
                const item = seen.get(row.originRef) ?? (await fetch(row.originRef));
                seen.set(row.originRef, item);
                verifyHit(scope, item, row, rev, query);
            }
        }
    }

    async function ranked(
        input: { query: string; limit?: number; mode?: "adaptive" | "phrase" },
        rev: number,
        fetch: Read,
        guard: () => void,
        active: AbortSignal,
        degrade: () => void,
        requireGrant: (action: "embed" | "rerank" | "cache") => void,
        markIncomplete: () => void,
        packing?: readonly string[],
    ): Promise<RankedHit[]> {
        const started = performance.now();
        fields(input, ["query", "limit", "mode"]);
        const { query, limit = 20, mode = "phrase" } = input;
        if (mode !== "phrase" && mode !== "adaptive") fail("SCOPE_DENIED");
        if (typeof query !== "string" || query.length > 512 || !Number.isInteger(limit) || limit < 1 || limit > 20)
            fail("BUDGET_EXCEEDED");
        if (/\p{Cs}/u.test(query) || query.includes("\0") || !safeForContext(query)) fail("SCOPE_DENIED");
        if (!/[\p{L}\p{N}]/u.test(query)) fail("NO_MATCH");
        counters.searches++;
        const literal = '"' + query.replaceAll('"', '""') + '"';
        guard();
        const punctuated = /[^\p{L}\p{N}\s]/u.test(query);
        const strict = punctuated && !(elisions && isElidedProse(query));
        if (literals && mode === "adaptive") requireGrant("cache");
        const rerank = mode === "adaptive" && !strict ? ranker : undefined;
        if (rerank) requireGrant("rerank");
        let vector: Float32Array | undefined;
        if (mode === "adaptive" && !strict && encoder) {
            requireGrant("embed");
            if (vectorCoverage(db, scope, encoder.model, rev).ready) {
                try {
                    [vector] = await (memo ? memo.lookup("query", [query], active) : encoder.encode([query], active));
                } catch (err) {
                    guard();
                    if (failure(err).code !== "INDEX_DEGRADED") throw err;
                    degrade();
                }
                guard();
                if (revision(db, scope) !== rev) fail("STALE_REVISION");
            } else degrade();
        }
        const rows = db.readTransaction(() => {
            if (mode === "phrase") return candidates(db, scope, { literal });
            // FTS tokenization discards punctuation. For symbols and quoted
            // diagnostics require the literal instead of accepting token-only hits.
            if (literals && revision(db, scope) !== rev) fail("STALE_REVISION");
            const exact = literalCandidates(db, scope, query, literals?.lookup(db, rev, query));
            if (strict) return exact;
            const bm25 = punctuated ? [] : candidates(db, scope, { literal });
            const byId = new Map([...bm25, ...exact].map((row) => [row.ref, row]));
            const semantic =
                vector && encoder ? vectorRanks(db, scope, encoder.model, vector, guard, markIncomplete) : [];
            const intent = queryIntent(query);
            if ((typos || proximity) && !exact.length && !bm25.length && !semantic.length && intent !== "code") {
                const lookup = (expression: string) => candidates(db, scope, { literal: expression });
                const nearby = proximity ? proximityCandidates(query, lookup) : [];
                return nearby.length || !typos ? nearby : typoCandidates(query, lookup);
            }
            return fuseRanks(intent, {
                semantic,
                bm25: bm25.map((row) => row.ref),
                exact: exact.map((row) => row.ref),
            }).map((hit) => {
                const row = byId.get(hit.ref) ?? candidates(db, scope, { ref: hit.ref })[0];
                if (!row) fail("INTEGRITY_ERROR");
                return row;
            });
        });
        if (!rows.length) fail("NO_MATCH");
        let eligible: RankedHit[] = [];
        const hashes = new Set<string>();
        const seen = new Map<string, Awaited<ReturnType<Read>>>();
        for (const row of rows) {
            if (!consolidate && eligible.length === (rerank ? 30 : limit)) {
                if (packing) markIncomplete();
                break;
            }
            const item = seen.get(row.originRef) ?? (await fetch(row.originRef));
            seen.set(row.originRef, item);
            const verifiedHit = verifyHit(scope, item, row, rev, query);
            if (consolidate || !hashes.has(verifiedHit.dedup)) {
                hashes.add(verifiedHit.dedup);
                eligible.push({ row, ...verifiedHit });
            }
        }
        if (consolidate) {
            eligible = groupEvents(eligible, seen, new Set(packing));
            const cap = rerank ? 30 : limit;
            // A full channel may have more copies beyond the SQL cutoff.
            if (rows.length >= 50 || eligible.length > cap) markIncomplete();
            eligible = eligible.slice(0, cap);
        }
        if (!rerank || eligible.length < 2) return eligible.slice(0, limit);
        guard();
        if (revision(db, scope) !== rev) fail("STALE_REVISION");
        // Leave 500 ms for the model and at least 250 ms for the final source checks.
        if (performance.now() - started >= 1250) {
            degrade();
            if (consolidate && eligible.length > limit) markIncomplete();
            return eligible.slice(0, limit);
        }
        let order: number[];
        try {
            order = await rerank(
                query,
                eligible.map((hit) => hit.indexed),
                active,
                consolidate,
            );
        } catch (err) {
            guard();
            if (failure(err).code !== "INDEX_DEGRADED") throw err;
            degrade();
            order = eligible.map((_, i) => i);
        }
        guard();
        if (revision(db, scope) !== rev) fail("STALE_REVISION");
        if (!order.length) fail("NO_MATCH");
        if ((packing || consolidate) && order.length > limit) markIncomplete();
        seen.clear();
        const hits = order.slice(0, limit).map((i) => eligible[i]);
        await recheckHits(hits, rev, query, fetch);
        return hits;
    }
    function pack(input: PackRequest, signal: AbortSignal | undefined, bookmarks: boolean) {
        const op = bookmarks ? "bookmarks" : "pack";
        return run(op, signal, async (rev, fetch, guard, active, degrade, requireGrant, markIncomplete) => {
            fields(input, ["query", "mode", "maxTokens", "maxBytes"]);
            const limits = evidenceLimits(input, rev, guard);
            const { query, mode } = input;
            const refs = hostPins(readPins, scope, rev);
            guard();
            const hits = await ranked(
                { query, mode },
                rev,
                fetch,
                guard,
                active,
                degrade,
                requireGrant,
                markIncomplete,
                refs,
            );
            const pins: RankedHit[] = [];
            for (const ref of refs) {
                guard();
                if (revision(db, scope) !== rev) fail("STALE_REVISION");
                const [row] = candidates(db, scope, { ref });
                if (!row) fail("SOURCE_GONE");
                const item = await fetch(row.originRef);
                pins.push({ row, ...verifyHit(scope, item, row, rev, query) });
            }
            const { result, cited } = packEvidence(
                rev, query, pins, hits, limits, guard, markIncomplete, consolidate, bookmarks ? scope : undefined,
            );
            // Token counting calls back into the host. A stable index
            // revision alone cannot attest to its archive or pin policy.
            function checkPins() {
                guard();
                const current = hostPins(readPins, scope, rev);
                if (current.length !== refs.length || current.some((ref, i) => ref !== refs[i])) fail("SCOPE_DENIED");
            }
            limits.recheck();
            checkPins();
            await recheckHits(cited, rev, query, fetch);
            // A host can replace the request while an archive read is in flight.
            limits.recheck();
            checkPins();
            return result;
        });
    }
    const port = {
        ingest(input: { originRef: string }, signal?: AbortSignal) {
            return run("ingest", signal, async (rev, fetch, guard) => {
                fields(input, ["originRef"]);
                const { originRef } = input;
                if (!opaque(originRef)) fail("SCOPE_DENIED");
                assertPresentable(db, scope, originRef);
                const item = await fetch(originRef);
                guard();
                counters.ingests++;
                const result = append(db, scope, item, rev);
                if (result.revision !== rev) literals?.clear();
                return result;
            });
        },

        vectorize(input: { originRef: string }, signal?: AbortSignal) {
            return run("embed", signal, async (rev, fetch, guard, active) => {
                fields(input, ["originRef"]);
                return encodeEvent(input.originRef, rev, fetch, guard, active);
            });
        },
        embeddingStatus() {
            try {
                if (closed || !encoder) fail("SCOPE_DENIED");
                check("status", "embed", "index", "load");
                if (durable) check("persist");
                if (exporting) fail("BUDGET_EXCEEDED");
                const value = vectorCoverage(db, scope, encoder.model, revision(db, scope));
                return { ok: true as const, value: { ...value, ...(memo ? { cache: memo.status() } : {}) } };
            } catch (error) {
                return failure(error);
            }
        },
        vectorizeNext(signal?: AbortSignal) {
            return run("embed", signal, async (rev, fetch, guard, active) => {
                if (!encoder) fail("SCOPE_DENIED");
                if (busyBackfill) fail("BUDGET_EXCEEDED");
                busyBackfill = true;
                try {
                    const row = nextMissingSource(
                        db,
                        scope,
                        encoder.model,
                        resume?.revision === rev ? resume.position : 0,
                    );
                    if (!row) return { indexed: 0, exhausted: true };
                    resume = { revision: rev, position: row.position };
                    const { indexed } = await encodeEvent(row.originRef, rev, fetch, guard, active);
                    return { indexed, exhausted: false };
                } finally {
                    busyBackfill = false;
                }
            });
        },
        search(input: { query: string; limit?: number; mode?: "adaptive" | "phrase" }, signal?: AbortSignal) {
            return run("search", signal, async (...args) => (await ranked(input, ...args)).map((hit) => hit.receipt));
        },
        aggregate(input: AggregateRequest, signal?: AbortSignal) {
            return run("aggregate", signal, async (rev, fetch, guard, _active, _degrade, _grant, incomplete) => {
                fields(input, ["query", "format", "revision", "maxTokens", "maxBytes", "maxEvents", "maxReadBytes"]);
                const request = { ...input };
                if (request.revision !== rev) fail("STALE_REVISION");
                if (request.maxTokens > 65536) fail("BUDGET_EXCEEDED");
                const limits = evidenceLimits(request, rev, guard);
                return aggregateEvents(db, scope, rev, request, limits, readPins, fetch, guard, incomplete);
            });
        },
        planSearch(input: PlanRequest, signal?: AbortSignal) {
            return run("plan", signal, async (rev, fetch, guard, _active, _degrade, _grant, incomplete) => {
                fields(input, ["query", "format", "limit", "revision", "maxTokens", "maxBytes"]);
                if (input.revision !== rev) fail("STALE_REVISION");
                if (input.maxTokens > 65536) fail("BUDGET_EXCEEDED");
                const plan = planQueries(input);
                const limits = evidenceLimits(input, rev, guard);
                return plannedEvidence(db, scope, rev, plan, limits, readPins, fetch, guard, () => counters.searches++, incomplete);
            });
        },
        pack(input: PackRequest, signal?: AbortSignal) {
            return pack(input, signal, false);
        },
        packBookmarks(input: PackRequest, signal?: AbortSignal) {
            return pack(input, signal, true);
        },

        recallProject(input: { revision: number; maxTokens: number; maxBytes?: number }, signal?: AbortSignal) {
            return run("project", signal, async (rev, fetch, guard) => {
                if (!project) fail("SCOPE_DENIED");
                fields(input, ["revision", "maxTokens", "maxBytes"]);
                if (input.revision !== rev) fail("STALE_REVISION");
                if (input.maxTokens > 65536) fail("BUDGET_EXCEEDED");
                const limits = evidenceLimits(input, rev, guard);
                return project(db, rev, limits, fetch, guard);
            });
        },
        recallLesson(
            input: { id: string; revision: number; maxTokens: number; maxBytes?: number },
            signal?: AbortSignal,
        ) {
            return run("experience", signal, async (rev, fetch, guard) => {
                if (!experience) fail("SCOPE_DENIED");
                fields(input, ["id", "revision", "maxTokens", "maxBytes"]);
                const { id } = input;
                if (!opaque(id)) fail("SCOPE_DENIED");
                if (input.revision !== rev) fail("STALE_REVISION");
                if (input.maxTokens > 65536) fail("BUDGET_EXCEEDED");
                const limits = evidenceLimits(input, rev, guard);
                return recallLesson(db, scope, rev, id, limits, experience, readPins, fetch, guard);
            });
        },
        recallProcedure(
            input: { id: string; revision: number; maxTokens: number; maxBytes?: number },
            signal?: AbortSignal,
        ) {
            return run("procedure", signal, async (rev, fetch, guard) => {
                if (!procedure) fail("SCOPE_DENIED");
                fields(input, ["id", "revision", "maxTokens", "maxBytes"]);
                const { id } = input;
                if (!opaque(id)) fail("SCOPE_DENIED");
                if (input.revision !== rev) fail("STALE_REVISION");
                if (input.maxTokens > 65536) fail("BUDGET_EXCEEDED");
                const limits = evidenceLimits(input, rev, guard);
                return recallProcedure(db, scope, rev, id, limits, procedure, requireOutput, readPins, fetch, guard);
            });
        },
        consolidateClaims(
            input: { refs: readonly string[]; revision: number; maxTokens: number; maxBytes?: number },
            signal?: AbortSignal,
        ) {
            return run("claims", signal, async (rev, fetch, guard) => {
                if (!claims) fail("SCOPE_DENIED");
                fields(input, ["refs", "revision", "maxTokens", "maxBytes"]);
                if (input.revision !== rev) fail("STALE_REVISION");
                if (input.maxTokens > 65536) fail("BUDGET_EXCEEDED");
                const limits = evidenceLimits(input, rev, guard);
                return claims.renderView(db, rev, { refs: input.refs }, limits, fetch, guard);
            });
        },
        queryClaims(
            input: { asOf: number; knownAt: number; revision: number; maxTokens: number; maxBytes?: number },
            signal?: AbortSignal,
        ) {
            return run("history", signal, async (rev, fetch, guard) => {
                if (!claims) fail("SCOPE_DENIED");
                fields(input, ["asOf", "knownAt", "revision", "maxTokens", "maxBytes"]);
                const { asOf, knownAt } = input;
                if (![asOf, knownAt].every((date) => Number.isSafeInteger(date) && date >= 0)) fail("SCOPE_DENIED");
                if (input.revision !== rev) fail("STALE_REVISION");
                if (input.maxTokens > 65536) fail("BUDGET_EXCEEDED");
                const limits = evidenceLimits(input, rev, guard);
                return claims.renderView(db, rev, { asOf, knownAt }, limits, fetch, guard);
            });
        },
        retainClaims(input: { revision: number; previous: string | null }, signal?: AbortSignal) {
            return run("retain", signal, async (rev, fetch, guard) => {
                fields(input, ["revision", "previous"]);
                const { previous } = input;
                if (!claims || claims.version !== archiveVersion) fail("SCOPE_DENIED");
                if (previous !== null && (typeof previous !== "string" || !/^[a-f0-9]{64}$/.test(previous)))
                    fail("SCOPE_DENIED");
                if (input.revision !== rev) fail("STALE_REVISION");
                const facts = await claims.capture(db, rev, fetch, guard);
                guard();
                return retainClaimArchive(db, scope, rev, claims.version, previous, facts);
            });
        },
        recallClaims(
            input: { seal: string; revision: number; asOf: number; knownAt: number; maxTokens: number; maxBytes?: number },
            signal?: AbortSignal,
        ) {
            return run("recall", signal, async (rev, fetch, guard) => {
                fields(input, ["seal", "revision", "asOf", "knownAt", "maxTokens", "maxBytes"]);
                const { seal, asOf, knownAt } = input;
                if (typeof seal !== "string" || !/^[a-f0-9]{64}$/.test(seal)) fail("SCOPE_DENIED");
                if (![asOf, knownAt].every((date) => Number.isSafeInteger(date) && date >= 0)) fail("SCOPE_DENIED");
                if (input.revision !== rev) fail("STALE_REVISION");
                if (input.maxTokens > 65536) fail("BUDGET_EXCEEDED");
                const limits = evidenceLimits(input, rev, guard);
                const saved = readClaimArchive(db, scope);
                if (!saved) fail("SOURCE_GONE");
                if (saved.version !== archiveVersion) fail("SCOPE_DENIED");
                if (saved.seal !== seal) fail("STALE_REVISION");
                const reader = localClaims({
                    version: saved.version,
                    history: () => saved.facts.map(f => f.change),
                    describe(_s, event) {
                        const row = saved.facts.find(f => f.change.originRef === event.originRef);
                        if (!row) fail("INTEGRITY_ERROR");
                        return row.claim;
                    },
                }, scope, readPins)!;
                const view = await reader.renderView(db, rev, { asOf, knownAt }, limits, fetch, guard);
                guard();
                if (readClaimArchive(db, scope)?.seal !== seal) fail("STALE_REVISION");
                return view;
            });
        },
        compact(input: CompactRequest, signal?: AbortSignal) {
            return run("compact", signal, async (rev, fetch, guard, active) => {
                if (!summaries) fail("SCOPE_DENIED");
                fields(input, ["revision", input && Object.hasOwn(input, "events") ? "events" : "children"]);
                return summaries.compact(input, rev, fetch, guard, active);
            });
        },
        scheduleCompaction(input: CompactRequest, signal?: AbortSignal) {
            return run("compact", signal, async (rev, fetch, guard) => {
                if (!summaries) fail("SCOPE_DENIED");
                fields(input, ["revision", input && Object.hasOwn(input, "events") ? "events" : "children"]);
                return summaries.schedule(input, rev, fetch, guard);
            });
        },
        runNextCompaction(signal?: AbortSignal) {
            return run("compact", signal, async (rev, fetch, guard, active) => {
                if (!summaries) fail("SCOPE_DENIED");
                return summaries.next(rev, fetch, guard, active, () => !closed);
            });
        },
        loadSummary(input: { id: string }, signal?: AbortSignal) {
            return run("summary", signal, async (rev, fetch, guard) => {
                if (!summaries) fail("SCOPE_DENIED");
                fields(input, ["id"]);
                return summaries.load(input.id, rev, fetch, guard);
            });
        },
        renderSummary(input: { id: string; revision: number; maxTokens: number; maxBytes?: number }, signal?: AbortSignal) {
            return run("render", signal, async (rev, fetch, guard) => {
                if (!summaries?.render) fail("SCOPE_DENIED");
                fields(input, ["id", "revision", "maxTokens", "maxBytes"]);
                const { id, revision } = input;
                if (revision !== rev) fail("STALE_REVISION");
                if (input.maxTokens > 65536) fail("BUDGET_EXCEEDED");
                const limits = evidenceLimits(input, rev, guard);
                // A summary cannot replace an indivisible host pin.
                if (hostPins(readPins, scope, rev).length) fail("SCOPE_DENIED");
                guard();
                const result = await summaries.render(id, rev, fetch, guard, limits);
                guard();
                if (hostPins(readPins, scope, rev).length) fail("SCOPE_DENIED");
                return result;
            });
        },
        bookmark(input: BookmarkRequest, signal?: AbortSignal) {
            return run("bookmark", signal, async (rev, fetch, guard) => {
                fields(input, ["ref", "revision", "startByte", "endByte"]);
                const selected = selection(input, rev);
                const { receipt } = await readSelection(selected, rev, fetch, guard);
                return receipt;
            });
        },
        loadBookmark(input: PageRequest, signal?: AbortSignal) {
            return run("bookmark", signal, async (rev, fetch, guard) => {
                fields(input, ["ref", "revision", "cursor", "maxBytes", "maxTokens"]);
                const ref = input.ref;
                const selected = decodeBookmark(ref);
                const { cursor, maxBytes, maxTokens, revision } = input;
                const request = pageRequest({ ref: selected.ref, cursor, maxBytes, maxTokens, revision }, rev, meter);
                counters.loads++;
                const { receipt, bytes, item } = await readSelection(selected, rev, fetch, guard);
                if (receipt.ref !== ref) fail("INTEGRITY_ERROR");
                const page = readPage(request, bytes, receipt.startByte, meter, guard);
                if (page.tokens) await recheckSource(item, fetch);
                return { receipt, ...page, authority: "data" as const };
            });
        },
        load(input: PageRequest, signal?: AbortSignal) {
            return run("load", signal, async (rev, fetch, guard) => {
                fields(input, ["ref", "revision", "cursor", "maxBytes", "maxTokens"]);
                const request = pageRequest(input, rev, meter);
                counters.loads++;
                guard();
                const [row] = db.readTransaction(() => candidates(db, scope, { ref: request.ref }));
                if (!row) fail("SOURCE_GONE");
                const item = await fetch(row.originRef);
                const { receipt, bytes } = verifyChunk(scope, item, row, rev);
                const page = readPage(request, bytes, receipt.startByte, meter, guard);
                if (page.tokens) await recheckSource(item, fetch);
                return { receipt, ...page, authority: "data" as const };
            });
        },
        previewForget(input: { originRef: string }) {
            try {
                deletionGuard();
                fields(input, ["originRef"]);
                if (!opaque(input.originRef)) fail("SCOPE_DENIED");
                candidate = preview(db, scope, input.originRef);
                expires = performance.now() + 60000;
                return { ok: true as const, value: candidate };
            } catch (err) {
                return failure(err);
            }
        },
        forget(token: ForgetPreview) {
            try {
                if (!candidate || token !== candidate) fail("SCOPE_DENIED");
                candidate = undefined;
                deletionGuard();
                if (performance.now() >= expires || token.revision !== revision(db, scope)) fail("STALE_REVISION");
                confirm(token);
                deletionGuard();
                if (performance.now() >= expires) fail("STALE_REVISION");
                const value = purge(db, scope, token);
                literals?.clear();
                memo?.clear();
                invalidateVectors(db);
                return { ok: true as const, value };
            } catch (err) {
                return failure(err);
            }
        },
        async backup(
            privateDirectory: string,
            signal?: AbortSignal,
        ): Promise<{ ok: true; value: Awaited<ReturnType<typeof snapshot>> } | ReturnType<typeof failure>> {
            let owns = false;
            const deadline = performance.now() + 30000;
            function guard() {
                if (closed || !durable) fail("SCOPE_DENIED");
                if (signal?.aborted) fail("CANCELLED");
                if (performance.now() >= deadline) fail("BUDGET_EXCEEDED");
                check("export", "load", "persist");
            }
            try {
                guard();
                if (exporting || pending.size) fail("BUDGET_EXCEEDED");
                owns = exporting = true;
                const value = await snapshot(db, scope, privateDirectory, guard);
                return { ok: true as const, value };
            } catch (err) {
                return failure(err);
            } finally {
                if (owns) {
                    exporting = false;
                    if (closed) db.close();
                }
            }
        },
        status() {
            try {
                if (closed) fail("SCOPE_DENIED");
                check("status");
                if (literals) check("cache");
                if (exporting) fail("BUDGET_EXCEEDED");
                if (durable) check("persist");
                return {
                    ok: true as const,
                    value: {
                        ...counters, revision: revision(db, scope), pending: pending.size,
                        ...(literals ? { literalCache: literals.status() } : {}),
                    },
                };
            } catch (err) {
                return failure(err);
            }
        },
        close() {
            if (closed) return;
            closed = true;
            connection?.close();
            literals?.clear();
            memo?.clear();
            invalidateVectors(db);
            for (const controller of pending) controller.abort();
            if (!exporting) db.close();
        },
    };
    return {
        ...port,
        connectMcp() {
            const authorize = () => {
                if (closed) fail("SCOPE_DENIED");
                check("mcp");
                if (durable) check("persist");
            };
            authorize();
            if (connection) fail("BUDGET_EXCEEDED");
            connection = readSession(port, !!meter, authorize, toolSignals, () => {
                connection = undefined;
            });
            return connection;
        },
    };
}

export function restoreContextIndex(host: ContextHost, options: Recovery) {
    try {
        const { scope, check } = isolate(host);
        fields(options, ["privateDirectory", "backupDirectory", "currentManifest"]);
        const value = recover(scope, options, () => check("restore", "persist", "index", "load"));
        return { ok: true as const, value };
    } catch (err) {
        return failure(err);
    }
}
