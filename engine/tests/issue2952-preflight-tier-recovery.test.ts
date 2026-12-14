import { getStore } from "../src/persist.ts";
import { getCacheLedger, setEgressUsageSink } from "../src/cache-ledger.ts";
import { contextAnalysisView, recordNudgeObservation } from "../src/context-analysis.ts";
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
process.env.NODE_ENV = "test";
import { createCore, createInitialState, defaultConfig, defaultPrompts, type CoreMessage } from "acp-kernel";
import type { ResolvedKernelConfig } from "../src/compress-settings.ts";
import type { Session } from "../src/session.ts";
import { visibleSummaryStubs } from "../src/stream.ts";
import { underPreflightBudget, withWireBudget } from "../src/bc2/wire-budget.js";
import { PreflightNoProgress, StalePreflightRevision, preflightCompress, type PreflightDeps } from "../src/preflight.ts";
import { ConfiguredSummaryPlan } from "../src/external-summary-runtime.js";

// #2952: the preflight futility gate bounded max-saving on RAW-message ranges
// only, ignoring recoverable T1/T2 summary-block mass. A tier-enabled session
// whose raw pool sat below the required reduction deadlocked at 502 even though
// distilling existing T1 blocks to T2/T3 would have closed the gap. Design A+C:
// defer the terminal verdict, run ONE bounded tier-distillation pass, re-measure,
// and fail honestly only when every tier is exhausted — never forwarding
// over-window. These tests pin the three shapes: positive recovery, honest
// all-tier exhaustion (no forward), and byte-identical tiers=false behavior.

// Bounded distillation cap mirrored from src/preflight.ts (MAX_TIER_DISTILL_CALLS).
const CAP = 6;

function filler(chars: number, tag: string): string {
    const unit = `${tag} alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega `;
    return unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);
}

interface FixtureOpts { limit: number; blockCount: number; blockChars: number; tailChars: number; }

// Builds a session whose history is already folded into `blockCount` tier-1
// blocks (large summaries) plus a small foldable early message (so raw
// potential > 0, tripping the futility gate) and a protected tail. The block
// mass dominates the payload, so the raw pool alone cannot close the deficit.
function buildFixture(o: FixtureOpts) {
    const core = createCore();
    const config = defaultConfig(o.limit);
    config.preserveRecentMessages = 1; // protect the tail (last) message
    config.preserveRecentTokens = 0;
    config.compress.minCompressRange = 100;
    const messages: CoreMessage[] = [
        { id: "early", role: "user", contentType: "text", text: filler(500, "EARLY") },
    ];
    for (let i = 0; i < o.blockCount; i++) {
        messages.push({ id: `u${i}`, role: "user", contentType: "text", text: filler(o.blockChars, `HISTU${i}`) });
        messages.push({ id: `a${i}`, role: "assistant", contentType: "text", text: filler(120, `HISTA${i}`) });
    }
    messages.push({ id: "tail", role: "user", contentType: "text", text: filler(o.tailChars, "TAIL") });
    const turn = core.processTurn({ messages, state: createInitialState(), config: { ...config, modelContextLimit: o.limit * 1000 }, tokenCount: o.limit * 1000, renderTags: "text-only" });
    const foldCfg = { ...config, preserveRecentMessages: 0, preserveRecentTokens: 0 };
    let state = turn.state;
    for (let i = 0; i < o.blockCount; i++) {
        const ref = turn.state.messageRefs.byRaw[`u${i}`];
        const c = core.applyCompression({ messages, state, config: foldCfg, ranges: [{ startRef: ref, endRef: ref, summary: filler(o.blockChars, `BLK${i}`) }] });
        state = c.state;
    }
    const activeBlocks = state.blocks.filter((b) => b.active);
    const session: Session = {
        id: "issue2952-preflight", meta: {}, metadata: {}, state,
        stats: { requests: 1, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: o.limit * 4, compressCreditTokens: 0, contextTokens: o.limit * 4, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        pendingRetrievals: [], createdAt: Date.now(), lastSeen: Date.now(), blockContents: new Map(), inFlight: 0, persisted: false,
    };
    return { core, config, messages, session, activeBlocks };
}

async function startSummaryUpstream(body: object): Promise<{ server: http.Server; url: string }> {
    const server = http.createServer((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address() as { port: number };
    return { server, url: `http://127.0.0.1:${addr.port}` };
}

function openAiBody(content: string): object {
    return { choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] };
}

function makePlan(url: string): ConfiguredSummaryPlan {
    return new ConfiguredSummaryPlan({ enabled: true, targets: [{ name: "sm", protocol: "openai", url, model: "sm", apiKey: "k" }] });
}

test("#2952: tier-enabled overflow recovers by distilling T1 blocks when the raw pool is insufficient", async () => {
    const { core, config, messages, session, activeBlocks } = buildFixture({ limit: 12000, blockCount: 6, blockChars: 18000, tailChars: 200 });
    assert.ok(activeBlocks.every((b) => b.tier === 1), "fixture seeds tier-1 blocks");
    const { server, url } = await startSummaryUpstream(openAiBody(filler(300, "CONDENSED")));
    try {
        const logs: string[] = [];
        const deps: PreflightDeps = {
            core, session, config, prompts: defaultPrompts, protocol: "responses",
            url: "http://127.0.0.1:9/v1/chat/completions", headers: {}, model: "test",
            externalSummary: makePlan(url), log: (_l, m) => { logs.push(m); },
        };
        const result = await preflightCompress(deps, messages);
        assert.equal(result.failure, undefined, `expected recovery, got failure: ${JSON.stringify(result.failure)}`);
        assert.equal(result.fitsWindow, true, `payload must fit after distillation (estimate ${result.payloadEstimate} vs limit 12000)`);
        const higherTiers = session.state.blocks.filter((b) => b.active && b.tier >= 2);
        assert.ok(higherTiers.length >= 1, `distillation must create a T2/T3 block (got ${higherTiers.length})`);
        assert.ok(result.externalDispatch && result.externalDispatch.calls >= 1, "recovery must spend at least one summary call");
        assert.ok(result.externalDispatch!.calls <= CAP, `recovery must respect the ${CAP}-call cap (used ${result.externalDispatch!.calls})`);
        assert.ok(result.compressedRanges >= 1, `recovery must count as a fold so the caller rebuilds THIS round's outbound request (compressedRanges=${result.compressedRanges})`);
        assert.ok(logs.some((l) => l.includes("#2952")), `must log the deferred tier-distillation recovery (logs: ${logs.join(" | ")})`);
    } finally {
        server.close();
    }
});

test("#2952: unknown-baseline mode — an over-window payload dominated by distillable T1 blocks is never marked fit-to-forward (constraint #1)", async () => {
    // Unknown baseline (no upstream usage anchor): the caller judges the window on the
    // upper-bound estimate (finalUpper), not the floorless payloadEstimate. The safety-
    // critical direction is that a payload that genuinely cannot be brought under the
    // window is NEVER reported as fitting — otherwise the caller forwards an over-window
    // request. A protected tail whose mass alone exceeds the 4000-token window is an
    // invariant floor no amount of T1->T2->T3 distillation removes, so fitsWindow must
    // read false regardless of whether the bounded distillation engages. (Per review
    // finding 1b, any engagement recomputes finalUpper from the post-fold view rather
    // than trusting a stale value; this pins the judgment's safety direction.)
    const { core, config, messages, session } = buildFixture({ limit: 4000, blockCount: 6, blockChars: 18000, tailChars: 24000 });
    const { server, url } = await startSummaryUpstream(openAiBody(filler(300, "CONDENSED")));
    try {
        const deps: PreflightDeps = {
            core, session, config, prompts: defaultPrompts, protocol: "responses",
            url: "http://127.0.0.1:9/v1/chat/completions", headers: {}, model: "test",
            unknownBaseline: true, externalSummary: makePlan(url), log: (_l, _m) => { /* ignore */ },
        };
        const result = await preflightCompress(deps, messages);
        assert.equal(result.fitsWindow, false, "an over-window payload must never be marked fit-to-forward in unknown-baseline mode");
        assert.ok(result.failure !== undefined, "an unrecovered over-window payload carries a failure verdict");
    } finally {
        server.close();
    }
});

test("#2952: when every tier is exhausted, fail honestly and never forward over-window", async () => {
    // A protected tail whose mass alone exceeds the window is an invariant floor:
    // no amount of T1->T2->T3 distillation can remove it, so recovery must run its
    // bounded attempts and then report all-tier exhaustion (kind "exhausted",
    // fitsWindow false => the caller will not forward an over-window request).
    const { core, config, messages, session } = buildFixture({ limit: 4000, blockCount: 6, blockChars: 18000, tailChars: 24000 });
    const { server, url } = await startSummaryUpstream(openAiBody(filler(300, "CONDENSED")));
    try {
        const logs: string[] = [];
        const deps: PreflightDeps = {
            core, session, config, prompts: defaultPrompts, protocol: "responses",
            url: "http://127.0.0.1:9/v1/chat/completions", headers: {}, model: "test",
            externalSummary: makePlan(url), log: (_l, m) => { logs.push(m); },
        };
        const result = await preflightCompress(deps, messages);
        assert.equal(result.failure?.kind, "exhausted", `expected honest exhaustion, got: ${JSON.stringify(result.failure)}`);
        // #3646 refined the blanket "every compression tier is exhausted" claim into
        // cause-specific reasons; this fixture ends with no tier holding two active
        // blocks (the T1 pairs were merged down to singletons plus higher tiers).
        assert.match(result.failure?.detail ?? "", /no tier held two or more active blocks to distill/i, `detail must name the real end state (got: ${result.failure?.detail})`);
        assert.equal(result.fitsWindow, false, "an unrecoverable payload must NOT be marked fit-to-forward");
        // Bounded: the recovery path must stop at the cap even though it cannot win.
        assert.ok(!result.externalDispatch || result.externalDispatch.calls <= CAP, `bounded to ${CAP} calls (used ${result.externalDispatch?.calls})`);
        assert.ok(logs.some((l) => l.includes("#2952")), "recovery must have been attempted (then failed)");
    } finally {
        server.close();
    }
});

test("#2952: tiers=false keeps the existing behavior — no distillation, old futility verdict", async () => {
    const { core, config, messages, session, activeBlocks } = buildFixture({ limit: 12000, blockCount: 6, blockChars: 18000, tailChars: 200 });
    (config as ResolvedKernelConfig).tiers.enabled = false;
    const logs: string[] = [];
    const deps: PreflightDeps = {
        core, session, config, prompts: defaultPrompts, protocol: "responses",
        // Port 9 refuses instantly: if recovery were (wrongly) entered, the stray
        // model-lane call surfaces as kind "upstream", not the old "exhausted".
        url: "http://127.0.0.1:9/v1/chat/completions", headers: {}, model: "test",
        log: (_l, m) => { logs.push(m); },
    };
    const result = await preflightCompress(deps, messages);
    assert.equal(result.failure?.kind, "exhausted", `expected the pre-existing exhaustion, got: ${JSON.stringify(result.failure)}`);
    assert.match(result.failure?.detail ?? "", /maximum possible saving|no combination of folds/i, `must keep the OLD futility wording (got: ${result.failure?.detail})`);
    assert.ok(!logs.some((l) => l.includes("#2952")), `tiers=false must not enter tier recovery (logs: ${logs.join(" | ")})`);
    assert.equal(session.state.blocks.filter((b) => b.active).length, activeBlocks.length, "no blocks may be created or destroyed when tiers=false");
});

test("tier recovery sends only approved inter-block messages, preserving their order", async () => {
    const {core, config, messages, session} = buildFixture({limit:12000, blockCount:6, blockChars:18000, tailChars:200});
    config.isMessageProtected = m => m.id === "a1";
    const requests: string[] = [];
    const server = http.createServer(async (req,res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        requests.push(body);
        res.writeHead(200, {"content-type":"application/json"});
        res.end(JSON.stringify(openAiBody(filler(300,"CONDENSED"))));
    });
    await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
    try {
        const {port} = server.address() as {port:number};
        const url = `http://127.0.0.1:${port}`;
        const result = await preflightCompress({
            core, session, config, prompts:defaultPrompts, protocol:"responses",
            url, headers:{}, model:"test", externalSummary:makePlan(url), log:()=>{},
        }, messages);
        assert.equal(result.fitsWindow,true);
        assert.ok(requests.some(r => r.includes("HISTA0") && r.indexOf("HISTA0") < r.indexOf("BLK1")));
        assert.ok(requests.every(r => !r.includes("HISTA1")));
        assert.ok(session.state.blocks.filter(b=>b.active).every(b=>!b.effectiveMessageIds.includes("a1")));
    } finally {
        server.close();
    }
});

test("BC2 checks the combined tier view before changing any live tier or credit", async (t) => {
    const { server, url } = await startSummaryUpstream(openAiBody(filler(300, "CONDENSED")));
    t.after(() => { server.close(); server.closeAllConnections(); });
    for (const accept of [false, true]) {
        const { core, session, config, messages } = buildFixture({ limit: 12000, blockCount: 6, blockChars: 18000, tailChars: 200 });
        const before = structuredClone(session.state.blocks);
        const plan = new ConfiguredSummaryPlan({
            enabled: true, targets: [{ name: "sm", protocol: "openai", url, model: "sm", apiKey: "k" }],
        }, undefined, process.env, session.id);
        let trials = 0;
        let hasDistillation = false;
        let liveChanged = false;
        const run = () => withWireBudget(
            () => ({ input: 100, limits: { window: 50000, output: 100, margin: 0 } }),
            () => underPreflightBudget(() => preflightCompress({
                core, session, config, prompts: defaultPrompts, protocol: "responses", overflowInput: 30000,
                url: "http://127.0.0.1:9/v1/chat/completions", headers: {}, model: "test",
                externalSummary: plan, log: () => {},
                priceCandidate(trial) {
                    trials++;
                    hasDistillation = trial.state.blocks.some((b) => b.active && b.tier >= 2);
                    liveChanged = session.state.blocks.some((b) => b.tier >= 2) || session.stats.compressCreditTokens !== 0;
                    return accept;
                },
            }, messages)),
        );
        if (accept) {
            const result = await run();
            assert.ok(result.fitsWindow);
            assert.ok(session.state.blocks.some((b) => b.active && b.tier >= 2));
            assert.ok(session.stats.compressCreditTokens > 0);
        } else {
            await assert.rejects(run, PreflightNoProgress);
            assert.deepEqual(session.state.blocks, before);
            assert.equal(session.stats.compressCreditTokens, 0);
            assert.equal(session.blockContents.size, 0);
        }
        assert.equal(trials, 1);
        assert.ok(hasDistillation);
        assert.equal(liveChanged, false);
        assert.ok(plan.stats.calls > 0 && plan.stats.calls <= 4);
        t.diagnostic(JSON.stringify({ accept, calls: plan.stats.calls, trials, liveChanged }));
    }
});

test("BC2 discards tier summaries after a concurrent in-place rewrite", async (t) => {
    const { server, url } = await startSummaryUpstream(openAiBody(filler(300, "CONDENSED")));
    t.after(() => { server.close(); server.closeAllConnections(); });
    const { core, session, config, messages } = buildFixture({ limit: 12000, blockCount: 6, blockChars: 18000, tailChars: 200 });
    const epoch = session.revisionEpoch;
    const plan = new ConfiguredSummaryPlan({
        enabled: true, targets: [{ name: "sm", protocol: "openai", url, model: "sm", apiKey: "k" }],
    }, undefined, process.env, session.id);
    const before = structuredClone(session.state.blocks);
    server.once("request", () => {
        session.state.blocks[0].summary = "PRIVATE_REVISED_BLOCK";
        before[0].summary = "PRIVATE_REVISED_BLOCK";
    });
    let trials = 0;
    const logs: string[] = [];
    const task = withWireBudget(
        () => ({ input: 100, limits: { window: 50000, output: 100, margin: 0 } }),
        () => underPreflightBudget(() => preflightCompress({
            core, session, config, prompts: defaultPrompts, protocol: "responses", overflowInput: 30000,
            url: "http://127.0.0.1:9/v1/chat/completions", headers: {}, model: "test",
            externalSummary: plan, log: (_level, message) => logs.push(message),
            priceCandidate() { trials++; return true; },
        }, messages)),
    );
    await assert.rejects(task, { message: "STALE_REVISION" });
    assert.equal(trials, 0);
    assert.equal(plan.stats.calls, 1);
    assert.equal(session.revisionEpoch, epoch);
    assert.deepEqual(session.state.blocks, before);
    assert.equal(session.stats.compressCreditTokens, 0);
    assert.equal(session.blockContents.size, 0);
    assert.doesNotMatch(logs.join("\n"), /PRIVATE_REVISED_BLOCK/);
});

test("BC2 rejects a real but protected tail reference outside the distillation manifest", async (t) => {
    const { core, session, config, messages } = buildFixture({ limit: 12000, blockCount: 6, blockChars: 18000, tailChars: 200 });
    const tail = session.state.messageRefs.byRaw.tail;
    assert.ok(tail);
    const { server, url } = await startSummaryUpstream(openAiBody("[" + tail + "] " + filler(280, "PRIVATE_TIER")));
    t.after(() => { server.close(); server.closeAllConnections(); });
    const before = structuredClone(session.state.blocks);
    const plan = new ConfiguredSummaryPlan({
        enabled: true, targets: [{ name: "sm", protocol: "openai", url, model: "sm", apiKey: "k" }],
    }, undefined, process.env, session.id);
    const logs: string[] = [];
    const result = withWireBudget(
        () => ({ input: 100, limits: { window: 50000, output: 100, margin: 0 } }),
        () => underPreflightBudget(() => preflightCompress({
            core, session, config, prompts: defaultPrompts, protocol: "responses", overflowInput: 30000,
            url: "http://127.0.0.1:9/v1/chat/completions", headers: {}, model: "test",
            externalSummary: plan, log: (_level, message) => logs.push(message),
            priceCandidate: () => true,
        }, messages)),
    );
    await assert.rejects(result, { message: "INTEGRITY_ERROR" });
    assert.equal(plan.stats.calls, 1);
    assert.deepEqual(session.state.blocks, before);
    assert.equal(session.stats.compressCreditTokens, 0);
    assert.equal(session.blockContents.size, 0);
    assert.doesNotMatch(logs.join("\n"), /PRIVATE_TIER/);
});

test("BC2 permits direct child citations returned from the selected distillation input", async (t) => {
    const { core, session, config, messages } = buildFixture({ limit: 12000, blockCount: 6, blockChars: 18000, tailChars: 200 });
    const citations: string[] = [];
    const server = http.createServer(async (req, res) => {
        let wire = "";
        for await (const chunk of req) wire += chunk;
        const id = /\[summarized (b\d+)[\]:]/.exec(wire)?.[1];
        if (!id) { res.writeHead(400); res.end(); return; }
        citations.push(id);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(openAiBody("[" + id + "] " + filler(280, "CONDENSED"))));
    });
    t.after(() => { server.close(); server.closeAllConnections(); });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const plan = new ConfiguredSummaryPlan({
        enabled: true, targets: [{ name: "sm", protocol: "openai", url, model: "sm", apiKey: "k" }],
    }, undefined, process.env, session.id);
    const result = await withWireBudget(
        () => ({ input: 100, limits: { window: 50000, output: 100, margin: 0 } }),
        () => underPreflightBudget(() => preflightCompress({
            core, session, config, prompts: defaultPrompts, protocol: "responses", overflowInput: 30000,
            url: "http://127.0.0.1:9/v1/chat/completions", headers: {}, model: "test",
            externalSummary: plan, log: () => {}, priceCandidate: () => true,
        }, messages)),
    );
    assert.ok(result.fitsWindow);
    assert.ok(citations.length > 0 && citations.length <= 4);
    for (const id of citations)
        assert.ok(session.state.blocks.some((b) => b.directBlockIds.includes(id) && b.summary.includes("[" + id + "]")));
});

for (const variant of ["copied", "growing", "missing", "partial", "exception", "usage", "ledger", "cancel", "fresh", "different"]) {
    const title = variant === "copied"
        ? "BC2 refuses a copied display fragment on the second tier fold before publishing the first"
        : variant === "missing"
            ? "BC2 refuses lost coverage in a second tier fold before publishing the first (#3322)"
        : variant === "growing"
            ? "BC2 refuses a growing second tier fold before publishing the first (#2748)"
        : ["usage", "ledger", "cancel"].includes(variant)
            ? "BC2 preserves the concurrent writer when pricing observes " + variant
        : variant === "partial" || variant === "exception"
            ? "BC2 discards all provisional effects on second tier " + variant
        : variant === "fresh"
            ? "BC2 records the entire batch even if the session has no ledger"
            : "BC2 preserves the exact-match contract for a distinct second tier summary";
    test(title, async (t) => {
        const { core, session, config, messages } = buildFixture({ limit: 9000, blockCount: 6, blockChars: 18000, tailChars: 200 });
        session.id = "tier-" + variant;
        for (let i = 0; i < 2; i++) recordNudgeObservation(session.id, { messages }, 30000, 9000, false);
        session.metadata.compressFailKeys = ["preexisting"];
        const ledger = getCacheLedger(session);
        if (variant === "fresh") delete session.metadata.cacheLedger;
        const firstStats = { ...session.stats };
        const abort = new AbortController();
        const pricingRace = ["usage", "ledger", "cancel"].includes(variant);
        session.metadata.effectiveCcr = { enabled: true };
        session.contentStore = { version: 1, byRef: {}, byHash: {} };
        const initialStore = session.contentStore;
        const saves: unknown[] = [];
        const events: number[] = [];
        const observed: number[][] = [];
        t.mock.method(getStore(), "scheduleSave", (s: unknown) => saves.push(s));
        setEgressUsageSink((id, batch) => {
            if (id !== session.id) return;
            events.push(batch.length);
            observed.push([session.state.blocks.length, session.blockContents.size,
                getCacheLedger(session).folds.length, contextAnalysisView(id)?.compressCommits ?? 0]);
        });
        t.after(() => setEgressUsageSink(null));
        let injected = 0;
        if (variant === "partial" || variant === "exception") {
            const apply = core.applyCompression.bind(core);
            core.applyCompression = args => {
                const out = apply(args);
                if (out.state.blocks.length === 8 && args.ranges[0]?.summary?.startsWith("Z")) {
                    // Only the real receipt path observes per-range errors.
                    Object.defineProperty(out.result, "errors", { get() {
                        injected++;
                        if (variant === "exception") throw new Error("private-receipt-error");
                        return ["private-receipt-error"];
                    } });
                }
                return out;
            };
        }
        if (variant === "missing") {
            // Simulate #3322 on the second tier result, including the preview.
            // Matching target IDs alone cannot prove coverage survived.
            const apply = core.applyCompression.bind(core);
            core.applyCompression = args => {
                const trial = apply(args);
                if (trial.state.blocks.length === 8) trial.state.blocks[7].effectiveMessageIds = [];
                return trial;
            };
        }
        const source = session.state.blocks.at(-1)!;
        source.compressCallId = "past-call";
        const text = source.summary;
        const stub = text.slice(0, 199) + "…";
        messages.splice(-1, 0, {
            id: "history-call", role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: "past-call",
            text: JSON.stringify({ content: [{ startId: source.startRef, endId: source.endRef, summary: text }] }),
        }, { id: "history-result", role: "tool", contentType: "tool-result", toolName: "compress", toolCallId: "past-call", text: "done" });
        const refs = session.state.messageRefs;
        refs.byRaw["history-call"] = "m00090";
        refs.byRef.m00090 = "history-call";
        refs.byRaw["history-result"] = "m00091";
        refs.byRef.m00091 = "history-result";
        assert.deepEqual([...visibleSummaryStubs(messages, session.state)], [stub]);
        const before = structuredClone(session.state.blocks);
        let attempts = 0;
        let priced = 0;
        const server = http.createServer((req, res) => {
            req.resume();
            res.writeHead(200, { "content-type": "application/json" });
            const second = variant === "copied" ? stub : variant === "growing" ? "界".repeat(14000) : "Z" + stub.slice(1);
            res.end(JSON.stringify(openAiBody(++attempts === 1 ? filler(300, "FIRST") : second)));
        });
        t.after(() => { server.close(); server.closeAllConnections(); });
        await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
        const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
        const plan = new ConfiguredSummaryPlan({
            enabled: true, targets: [{ name: "sm", protocol: "openai", url, model: "sm", apiKey: "k" }],
        }, undefined, process.env, session.id);
        const logs: string[] = [];
        const result = withWireBudget(
            () => ({ input: 100, limits: { window: 50000, output: 100, margin: 0 } }),
            () => underPreflightBudget(() => preflightCompress({
                core, session, config, prompts: defaultPrompts, protocol: "responses", overflowInput: 30000,
                url: "http://127.0.0.1:9/v1/chat/completions", headers: {}, model: "test",
                externalSummary: plan, log: (_level, message) => logs.push(message), signal: abort.signal,
                priceCandidate() {
                    priced++;
                    if (variant === "usage") session.stats.lastInputTokens++;
                    if (variant === "ledger") ledger.sampleSeq++;
                    if (variant === "cancel") abort.abort();
                    return true;
                },
            }, messages)),
        );
        if (variant === "different" || variant === "fresh") {
            const accepted = await result;
            assert.equal(attempts, 2);
            assert.equal(priced, 1);
            assert.equal(accepted.compressedRanges, 2);
            assert.equal(getCacheLedger(session).folds.length, 2);
            assert.deepEqual(events, [2]);
            assert.deepEqual(observed, [[8, 2, 2, 2]]);
            assert.deepEqual(initialStore, { version: 1, byRef: {}, byHash: {} });
            assert.equal(contextAnalysisView(session.id)?.compressCommits, 2);
            assert.equal(session.metadata.compressFailKeys, undefined);
            assert.equal(saves.length, 1);
            assert.equal(saves[0], session);
            assert.equal(session.pendingLedgerAlign, true);
            assert.equal(session.state.blocks.length, before.length + 2);
            assert.ok(session.stats.compressCreditTokens > 0);
            return;
        }
        const error = await result.then(() => undefined, err => err);
        t.diagnostic(JSON.stringify({ batchEffects: variant, injected, events, saves: saves.length,
            commits: contextAnalysisView(session.id)?.compressCommits ?? 0, ledger: ledger.folds.length,
            attempts, priced, newBlocks: session.state.blocks.length - before.length,
            credits: session.stats.compressCreditTokens, cached: session.blockContents.size }));
        assert.ok(variant === "usage" || variant === "ledger" ? error instanceof StalePreflightRevision : error instanceof PreflightNoProgress);
        if (variant === "partial" || variant === "exception") assert.ok(injected > 0);
        assert.equal(events.length, 0);
        assert.equal(saves.length, 0);
        assert.equal(ledger.folds.length, 0);
        assert.equal(getCacheLedger(session).folds.length, 0);
        assert.equal(contextAnalysisView(session.id)?.compressCommits ?? 0, 0);
        assert.equal(session.lastCompress, undefined);
        assert.equal(session.pendingLedgerAlign, undefined);
        assert.deepEqual(session.metadata.compressFailKeys, ["preexisting"]);
        if (variant === "usage") firstStats.lastInputTokens++;
        assert.deepEqual(session.stats, firstStats);
        assert.equal(ledger.sampleSeq, variant === "ledger" ? 1 : 0);
        assert.equal(session.contentStore, initialStore);
        assert.deepEqual(initialStore, { version: 1, byRef: {}, byHash: {} });
        assert.equal(session.contentStoreDirty, undefined);
        assert.doesNotMatch(logs.join("\n"), /private-receipt-error/);
        assert.equal(attempts, 2);
        assert.equal(session.state.blocks.length, before.length);
        assert.deepEqual(session.state.blocks, before);
        assert.equal(priced, pricingRace ? 1 : 0);
        assert.equal(session.stats.compressCreditTokens, 0);
        assert.equal(session.blockContents.size, 0);
        assert.doesNotMatch(logs.join("\n"), /BLK5 alpha/);
    });
}
