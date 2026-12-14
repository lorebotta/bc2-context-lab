import { createContextOrchestrator } from "../dist/index.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpus } from "node:os";
import { readFileSync, writeFileSync } from "node:fs";
const endpoint = "http://127.0.0.1:9/v1/responses";
const scope = Symbol();
const profiles = ["large", "small"].map((model, i) => ({
    model,
    endpoint,
    wire: "responses",
    revision: "bytes",
    window: i ? 1024 : 4096,
    maxInput: 4096,
    maxOutput: 64,
    margin: 32,
    count: (body) => ({ upper: Buffer.byteLength(body), revision: "bytes" }),
    pricesUsdPerMillion: {
        version: "synthetic-v1",
        input: i ? 1 : 4,
        cacheRead: 0,
        cacheWrite: i ? 1 : 4,
        output: i ? 2 : 8,
    },
}));
const routes = profiles.map(({ model }, i) => ({
    id: model,
    endpoint,
    model,
    modelVersion: model + "-1",
    tasks: i ? ["summary"] : ["summary", "reasoning"],
}));
const app = createContextOrchestrator(profiles, { modelRouting: { scope, currentScope: () => scope, routes } });
const tasks = Array.from({ length: 96 }, (_, i) => {
    const task = i % 3 ? "summary" : "reasoning";
    const candidates = routes.map(({ id }) => ({
        id,
        body: JSON.stringify({ model: id, input: "x".repeat(32 + i * 16), max_output_tokens: 64 }),
    }));
    return {
        fixed: { task, candidates: candidates.slice(0, 1), maxMicroUsd: 10000 },
        choice: { task, candidates, maxMicroUsd: 10000 },
    };
});
function run(mode) {
    const cpu = process.cpuUsage();
    const start = process.hrtime.bigint();
    const answers = tasks.map((task) => app.route(task[mode]));
    const ns = Number(process.hrtime.bigint() - start);
    const used = process.cpuUsage(cpu);
    const decisions = answers.map((answer, i) => {
        assert.equal(answer?.kind, "model");
        const selected = tasks[i][mode].candidates.find((c) => c.id === answer.id);
        assert.equal(answer.request, createHash("sha256").update(selected.body).digest("hex"));
        assert.equal(answer.remote, false);
        assert.equal(answer.modelVersion, answer.id + "-1");
        assert.equal(answer.priceVersion, "synthetic-v1");
        return [answer.id, answer.maxMicroUsd];
    });
    return { ns, cpuUs: used.user + used.system, rss: process.memoryUsage().rss, decisions };
}
function pair(i) {
    const first = i % 2 ? "choice" : "fixed";
    const second = i % 2 ? "fixed" : "choice";
    return { first, [first]: run(first), [second]: run(second) };
}
const warmup = Array.from({ length: 4 }, (_, i) => pair(i));
const blocks = Array.from({ length: 24 }, (_, i) => pair(i));
const source = createHash("sha256")
    .update(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n"))
    .digest("hex");
writeFileSync(
    "audit/model-routing.json",
    JSON.stringify({
        platform: process.platform,
        node: process.version,
        cpu: cpus()[0]?.model,
        source,
        warmup,
        blocks,
    }) + "\n",
);
