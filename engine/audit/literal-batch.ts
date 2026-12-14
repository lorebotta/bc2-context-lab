import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { cpus } from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { once } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import { dataset, lookup, queries, width } from "./literal-fixture.ts";
const clock = () => Number(process.hrtime.bigint() / 1000n);
type Answers = number[][];
async function measure(work: () => Answers | Promise<Answers>) {
    await tick();
    const before = process.cpuUsage(),
        start = clock();
    const next = tick().then(() => clock() - start);
    const ids = await work();
    const us = clock() - start,
        cpu = process.cpuUsage(before),
        mem = process.memoryUsage();
    return { us, cpuUs: cpu.user + cpu.system, lagUs: await next, heap: mem.heapUsed, rss: mem.rss, ids };
}
type Trial = Awaited<ReturnType<typeof measure>>;
async function run(n: number) {
    const start = clock();
    const data = dataset(n);
    const packedUs = clock() - start;
    const db = new DatabaseSync(":memory:");
    try {
        const t = clock();
        db.exec("CREATE TABLE chunks(content BLOB NOT NULL) STRICT;BEGIN");
        const add = db.prepare("INSERT INTO chunks VALUES(?)");
        for (let i = 0; i < n; i++) add.run(data.subarray(i * width, (i + 1) * width - 1));
        db.exec("COMMIT");
        const sqlLoadUs = clock() - t;
        const rounds = [];
        const arms = ["direct", "worker", "sql"] as const;
        for (let i = 0; i < 6; i++) {
            const pair = {} as Record<(typeof arms)[number], { cold: Trial; warm: Trial }>;
            for (let k = 0; k < 3; k++) {
                const mode = arms[(i + (i < 3 ? k : 3 - k)) % 3];
                let thread: Worker | undefined;
                let stmt: ReturnType<typeof db.prepare> | undefined;
                function execute(): Answers | Promise<Answers> {
                    if (mode === "direct") return lookup(data);
                    if (mode === "worker") {
                        thread ??= new Worker(new URL(import.meta.url), { workerData: data.buffer });
                        const answer = once(thread, "message", { signal: AbortSignal.timeout(10000) });
                        thread.postMessage("run");
                        return answer.then(([ids]) => ids);
                    }
                    stmt ??= db.prepare(
                        "SELECT rowid-1 AS id FROM chunks WHERE instr(content,?)>0 ORDER BY rowid LIMIT 50",
                    );
                    return queries.map((q) => stmt!.all(Buffer.from(q)).map((r) => Number(r.id)));
                }
                try {
                    pair[mode] = { cold: await measure(execute), warm: await measure(execute) };
                } finally {
                    await thread?.terminate();
                }
            }
            rounds.push(pair);
        }
        console.log({ n, packedUs, sqlLoadUs });
        return { n, packedUs, sqlLoadUs, rounds };
    } finally {
        db.close();
    }
}
if (isMainThread) {
    const runs = [];
    for (const n of [10000, 100000, 1000000]) runs.push(await run(n));
    const checksums = Object.fromEntries(
        ["audit/literal-fixture.ts", "audit/literal-batch.ts"].map((path) => [
            path,
            createHash("sha256").update(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).digest("hex"),
        ]),
    );
    writeFileSync(
        "audit/literal-batch.json",
        JSON.stringify({
            checksums,
            node: process.version,
            cpu: cpus()[0]?.model,
            platform: process.platform,
            sqlite: process.versions.sqlite,
            runs,
        }) + "\n",
    );
} else {
    const data = Buffer.from(workerData);
    parentPort!.on("message", () => parentPort!.postMessage(lookup(data)));
}
