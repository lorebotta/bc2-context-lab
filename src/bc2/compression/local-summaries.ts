import type { SqliteDatabase } from "../../storage/driver.ts";
import { revision } from "../memory/episodic.ts";
import { safeForContext } from "../security/memory-policy.ts";
import { summaryJobs } from "./summary-jobs.ts";
import { failure, fail, opaque, type Membership } from "../security/scope-isolation.ts";
import { bookmarkReceipt, type textMeter } from "../retrieval/source-page.ts";
import { summaryPool } from "./async-compaction.ts";
import {
    aggregate,
    leaf,
    readSummary,
    project,
    commitSummary,
    summaryKey,
    type Source,
    type Manifest,
} from "./summary-dag.ts";

export interface LocalCompaction {
    readonly render?: boolean;
    readonly modelId: string;
    readonly promptVersion: string;
    // The host checks complete tool groups, protected ranges, retention
    // and its own current immutable revision before approving a range.
    isSealed(
        scope: Membership,
        events: readonly Readonly<Pick<Source, "originRef" | "sha256" | "seq" | "occurredAt">>[],
        revision: number,
    ): boolean;
    select(input: string, signal: AbortSignal): Promise<string>;
}
export type CompactRequest = { revision: number; events: string[] } | { revision: number; children: string[] };
type Fetch = (origin: string) => Promise<Source>;
type Guard = () => void;
export function localSummaries(
    db: SqliteDatabase,
    scope: Membership,
    config: LocalCompaction | undefined,
    meter: ReturnType<typeof textMeter>,
    tokenizer: string | undefined,
) {
    if (config === undefined) return;
    if (
        !config ||
        !meter ||
        !opaque(tokenizer) ||
        !opaque(config.modelId) ||
        !opaque(config.promptVersion) ||
        typeof config.select !== "function" ||
        typeof config.isSealed !== "function"
    )
        fail("SCOPE_DENIED");
    const count = meter;
    const profile = { modelId: config.modelId, promptVersion: config.promptVersion, tokenizer };
    const select = config.select.bind(config);
    const isSealed = config.isSealed.bind(config);

    function check(rev: number, guard: Guard, plan: Manifest) {
        guard();
        let approved = false;
        try {
            const events = plan.sources.map(({ originRef, seq, occurredAt, sha256 }) =>
                Object.freeze({ originRef, seq, occurredAt, sha256 }),
            );
            approved = isSealed(scope, Object.freeze(events), rev) === true;
        } catch {
            /* never expose host diagnostic text */
        }
        if (!approved) fail("SCOPE_DENIED");
        guard();
        if (revision(db, scope) !== rev) fail("STALE_REVISION");
    }
    async function verify(rev: number, fetch: Fetch, guard: Guard, plan: Manifest, recheckBudget?: Guard) {
        check(rev, guard, plan);
        for (const e of plan.sources) {
            const item = await fetch(e.originRef);
            if (item.seq !== e.seq || item.sha256 !== e.sha256 || item.occurredAt !== e.occurredAt)
                fail("INTEGRITY_ERROR");
        }
        recheckBudget?.();
        check(rev, guard, plan);
    }
    const jobs = summaryJobs(db, scope, profile);
    type Lease = NonNullable<ReturnType<typeof jobs.claim>>;
    const direct = new Map<string, number>();
    function directCost() {
        let n = 0;
        for (const value of direct.values()) n += value;
        return { tokens: n, jobs: direct.size };
    }
    async function prepare(input: CompactRequest, rev: number, fetch: Fetch, guard: Guard) {
        if (!Number.isSafeInteger(input.revision) || input.revision !== rev) fail("STALE_REVISION");
        const leafRequest = Object.hasOwn(input, "events");
        const refs = "events" in input ? input.events : input.children;
        if (!Array.isArray(refs) || !refs.length || refs.length > 8) fail("BUDGET_EXCEEDED");
        const names: string[] = [];
        for (let i = 0; i < refs.length; i++) {
            const item = Object.getOwnPropertyDescriptor(refs, i)?.value;
            if (!opaque(item)) fail("SCOPE_DENIED");
            names.push(item);
        }
        guard();
        const plan = leafRequest ? leaf(db, scope, names) : aggregate(db, scope, names, rev);
        const id = summaryKey(scope, plan, profile);
        await verify(rev, fetch, guard, plan);
        const existing = readSummary(db, scope, id, rev);
        if (existing) return { ready: true as const, receipt: existing.receipt };
        const payload = JSON.stringify({ generation: plan.generation, entries: plan.entries });
        const bytes = Buffer.byteLength(payload);
        if (bytes > 131072) fail("BUDGET_EXCEEDED");
        const inputTokens = count(payload).upper;
        check(rev, guard, plan);
        const request = leafRequest ? { revision: rev, events: names } : { revision: rev, children: names };
        return { ready: false as const, request, id, plan, payload, inputTokens, bytes };
    }
    async function schedule(input: CompactRequest, rev: number, fetch: Fetch, guard: Guard) {
        const work = await prepare(input, rev, fetch, guard);
        guard();
        if (work.ready) return { id: work.receipt.id, state: "ready" as const };
        if (direct.has(work.id)) fail("BUDGET_EXCEEDED");
        check(rev, guard, work.plan);
        if (readSummary(db, scope, work.id, rev)) return { id: work.id, state: "ready" as const };
        jobs.enqueue(work.id, work.request, work.inputTokens, directCost());
        return { id: work.id, state: "pending" as const };
    }
    async function compact(
        input: CompactRequest,
        rev: number,
        fetch: Fetch,
        guard: Guard,
        signal: AbortSignal,
        lease?: Lease,
    ) {
        const work = await prepare(input, rev, fetch, guard);
        guard();
        if (work.ready) {
            if (lease) {
                if (lease.id !== work.receipt.id) fail("INTEGRITY_ERROR");
                lease.retire(false);
            }
            return work.receipt;
        }
        const { id, plan, inputTokens, payload, bytes } = work;
        if (lease) {
            if (id !== lease.id || inputTokens !== lease.tokens) fail("INTEGRITY_ERROR");
        } else {
            if (direct.has(id) || jobs.find(id)) fail("BUDGET_EXCEEDED");
            jobs.capacity(inputTokens, directCost());
            direct.set(id, inputTokens);
        }
        let saturated = false;
        const unlock = await summaryPool.acquire(
            { scope: scope.scopeId, session: scope.sessionId, id, tokens: inputTokens, bytes },
            signal,
            () => {
                saturated = true;
            },
        );
        if (!unlock) {
            if (!lease) direct.delete(id);
            guard();
            if (lease && saturated) fail("INDEX_DEGRADED");
            fail("BUDGET_EXCEEDED");
        }
        const release = () => {
            if (!lease) direct.delete(id);
            unlock();
        };
        let inFlight: Promise<string> | undefined;
        try {
            await verify(rev, fetch, guard, plan);
            // A duplicate may have completed while this reader waited.
            const prior = readSummary(db, scope, id, rev);
            if (prior) {
                lease?.retire(false);
                return prior.receipt;
            }
            check(rev, guard, plan);
            lease?.heartbeat();
            let abort = () => {};
            const stopped = new Promise<never>((_, reject) => {
                abort = () => reject(new Error("cancelled"));
                signal.addEventListener("abort", abort, { once: true });
            });
            let raw: string;
            try {
                inFlight = Promise.resolve(select(payload, signal));
                raw = await Promise.race([inFlight, stopped]);
            } catch {
                guard();
                if (revision(db, scope) !== rev) fail("STALE_REVISION");
                fail("INDEX_DEGRADED");
            } finally {
                signal.removeEventListener("abort", abort);
            }
            check(rev, guard, plan);
            const { entries, picks } = project(plan, raw);
            if (!safeForContext(entries)) fail("INTEGRITY_ERROR");
            const outputTokens = count(JSON.stringify({ generation: plan.generation, entries })).upper;
            if (outputTokens >= inputTokens) fail("BUDGET_EXCEEDED");
            await verify(rev, fetch, guard, plan);
            check(rev, guard, plan);
            const commit = () =>
                commitSummary(
                    db,
                    scope,
                    plan,
                    {
                        ...profile,
                        id,
                        generation: plan.generation,
                        sourceRevision: rev,
                        createdAt: Date.now(),
                        inputTokens,
                        outputTokens,
                    },
                    picks,
                );
            return lease ? lease.publish(commit) : commit();
        } finally {
            // Hold the queue identity until commit. If the consumer was
            // cancelled, keep charging an uncooperative selector until it settles.
            if (inFlight) inFlight.then(release, release);
            else release();
        }
    }
    async function next(rev: number, fetch: Fetch, guard: Guard, signal: AbortSignal, isOpen: () => boolean) {
        guard();
        const lease = jobs.claim(rev);
        if (!lease) return null;
        const worker = new AbortController();
        const active = AbortSignal.any([signal, worker.signal]);
        const timer = setInterval(() => {
            try {
                guard();
                lease.heartbeat();
            } catch (error) {
                worker.abort(error);
                clearInterval(timer);
            }
        }, 250);
        try {
            const live = () => {
                guard();
                if (worker.signal.aborted) throw worker.signal.reason;
                if (revision(db, scope) !== rev) fail("STALE_REVISION");
            };
            return await compact(lease.input, rev, fetch, live, active, lease);
        } catch (error) {
            if (isOpen() && revision(db, scope) === rev) {
                lease.retire(failure(error).code === "INDEX_DEGRADED");
            }
            throw error;
        } finally {
            clearInterval(timer);
        }
    }
    async function verifiedNode(id: string, rev: number, fetch: Fetch, guard: Guard) {
        const node = readSummary(db, scope, id, rev);
        if (!node) fail("SOURCE_GONE");
        const { plan, receipt, entries } = node;
        await verify(rev, fetch, guard, plan);
        if (!safeForContext(entries)) fail("INTEGRITY_ERROR");
        const coverage = plan.sources.map(({ bytes }, i) =>
            bookmarkReceipt(scope, { ref: plan.refs[i][0], startByte: 0, endByte: bytes.length }, bytes, rev),
        );
        return { plan, receipt, entries, coverage };
    }
    async function load(id: string, rev: number, fetch: Fetch, guard: Guard) {
        const { receipt, entries, coverage } = await verifiedNode(id, rev, fetch, guard);
        return { receipt, entries, coverage, authority: "data" as const };
    }
    async function render(
        id: string,
        rev: number,
        fetch: Fetch,
        guard: Guard,
        limits: { maxBytes: number; maxTokens: number; recheck(): void },
    ) {
        const { plan, receipt, entries, coverage } = await verifiedNode(id, rev, fetch, guard);
        if (summaryKey(scope, plan, profile) !== receipt.id) fail("SCOPE_DENIED");
        const generation = plan.generation;
        const data = {
            authority: "data",
            revision: rev,
            id,
            generation,
            coverage,
            entries: entries.map((entry) => {
                const source = plan.refs.findIndex((refs) => refs.includes(entry.ref));
                if (source < 0) fail("INTEGRITY_ERROR");
                return { source, ...entry };
            }),
        };
        if (!safeForContext(data)) fail("INTEGRITY_ERROR");
        const json = JSON.stringify(data).replace(/[<>&]/g, (c) => "\\u00" + c.charCodeAt(0).toString(16));
        const bytes = Buffer.byteLength(json);
        if (bytes > limits.maxBytes) fail("BUDGET_EXCEEDED");
        const original = JSON.stringify({ generation, entries: plan.entries });
        if (Buffer.byteLength(original) > 131072) fail("BUDGET_EXCEEDED");
        function price(text: string) {
            check(rev, guard, plan);
            try {
                return count(text);
            } finally {
                check(rev, guard, plan);
            }
        }
        const comparedTokens = price(original).upper;
        const tokens = price(json);
        if (tokens.upper > limits.maxTokens || tokens.upper >= comparedTokens) fail("BUDGET_EXCEEDED");
        limits.recheck();
        await verify(rev, fetch, guard, plan, limits.recheck);
        return { json, bytes, tokens, comparedTokens };
    }
    return { compact, schedule, next, load, render: config.render === true ? render : undefined };
}
