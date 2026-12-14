// Run from the repository root after npm run build. In-memory fixtures only.
// No network or credential. This does not start the gateway or send a request.
import { createContextOrchestrator, openContextIndex } from "../dist/index.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const endpoint = "http://127.0.0.1:9/v1/responses";
const model = "offline";
const tokenizer = {
    revision: "fixture-bytes",
    count: (text) => ({ upper: Buffer.byteLength(text), revision: "fixture-bytes" }),
};
const identity = Symbol();
let active = true;
const app = createContextOrchestrator(
    [
        {
            endpoint,
            model,
            wire: "responses",
            window: 8192,
            maxInput: 7900,
            maxOutput: 512,
            margin: 96,
            ...tokenizer,
        },
    ],
    {
        modelRouting: {
            scope: identity,
            currentScope: () => (active ? identity : null),
            routes: [{ id: "fixture", model, endpoint, modelVersion: "v1", tasks: ["summary"] }],
        },
    },
);
const principal = Object.freeze({ principalId: "owner", scopeId: "project", sessionId: "example", version: 1 });
const actions = new Set([
    "open",
    "ingest",
    "index",
    "status",
    "load",
    "search",
    "cache",
    "plan",
    "aggregate",
    "bookmark",
    "pack",
    "mcp",
]);
const archive = new Map(["alpha βeta", "alpha", "βeta", "other"].map((text, i) => ["note-" + i, { seq: i + 1, text }]));
let reads = 0;
const request = (input) => JSON.stringify({ model, input, max_output_tokens: 256 });
let body = request("Count the matching notes");
const budget = () => app.evidenceBudget(endpoint, body, 64);
const index = openContextIndex({
    authorize: (action) => (active && actions.has(action) ? principal : null),
    localTokenizer: tokenizer,
    localEvidenceBudget: budget,
    localLiteralCache: { ttlMs: 30000, maxBytes: 65536 },
    localQueryPlanning: true,
    localAggregation: true,
    async readSource(scope, originRef, signal) {
        if (!active || signal.aborted || scope.sessionId !== principal.sessionId) return null;
        const row = archive.get(originRef);
        if (!row) return null;
        reads++;
        return {
            ...scope,
            originRef,
            seq: row.seq,
            occurredAt: row.seq,
            visibility: "indexable",
            bytes: Buffer.from(row.text),
        };
    },
});
function checked(result) {
    if (!result.ok) throw Error(result.code);
    if (result.incomplete || result.degraded) throw Error("INCOMPLETE");
    return result.value;
}
try {
    for (const originRef of archive.keys()) checked(await index.ingest({ originRef }));
    const revision = checked(index.status()).revision;
    const ask = { query: "- alpha\n- βeta", format: "list", revision, maxTokens: 8192 };
    const plan = JSON.parse(checked(await index.planSearch(ask)).json);
    const matches = plan.steps.flatMap((step) => step.matches);
    let recovered = 0;
    for (const [i, step] of plan.steps.entries())
        for (const match of step.matches) {
            const { bytes } = checked(await index.loadBookmark({ revision, ref: match.ref }));
            assert.equal(createHash("sha256").update(bytes).digest("hex"), match.sha256);
            assert.equal(Buffer.from(bytes).toString(), ["alpha", "βeta"][i]);
            recovered++;
        }
    const route = app.route({ task: "count" });
    assert.equal(route.kind, "tool");
    const count = { ...ask, maxEvents: 4, maxReadBytes: 1024 };
    const result = checked(await index.aggregate(count));
    const data = JSON.parse(result.json);
    assert.equal(data.status, "exact");
    const allowance = budget().maxTokens;
    assert.ok(result.tokens.upper <= allowance);
    const session = index.connectMcp();
    const dispatch = async (id, method, params = {}) => {
        const reply = await session.dispatch(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params })));
        return reply && JSON.parse(reply);
    };
    await dispatch(1, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "local", version: "1" },
    });
    await dispatch(undefined, "notifications/initialized");
    const tools = (await dispatch(2, "tools/list")).result.tools;
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ["bc2_load", "bc2_pack", "bc2_search", "bc2_status"]);
    assert.equal((await dispatch(3, "tools/call", { name: "bc2_aggregate", arguments: {} })).error.code, -32602);
    for (const id of [4, 5]) {
        const reply = await dispatch(id, "tools/call", {
            name: "bc2_search",
            arguments: { query: "alpha", mode: "adaptive" },
        });
        assert.equal(reply.result.isError, false);
        assert.equal(JSON.parse(reply.result.content[0].text).value.length, 2);
    }
    const cacheHits = checked(index.status()).literalCache.hits;
    const before = reads;
    body = request("x".repeat(8192));
    const tightBudget = (await index.aggregate(count)).code;
    assert.equal(tightBudget, "BUDGET_EXCEEDED");
    assert.equal(reads, before);
    active = false;
    const denied = await index.aggregate(count);
    assert.equal(denied.code, "SCOPE_DENIED");
    assert.equal(app.route({ task: "count" }), null);
    const source = createHash("sha256")
        .update(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n"))
        .digest("hex");
    console.log(
        JSON.stringify({
            source,
            counts: data.counts,
            authority: data.authority,
            bytes: result.bytes,
            allowance,
            planned: matches.length,
            recovered,
            tools: tools.length,
            cacheHits,
            revokedReads: reads - before,
            modelCalls: data.modelCalls,
            userOutput: denied.code,
            tightBudget,
        }),
    );
} finally {
    index.close();
}
