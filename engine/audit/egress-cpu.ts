// Summarize the test process only. CPU samples are counts, not wall time.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

type Profile = {
    startTime: number;
    endTime: number;
    nodes: { id: number; children?: number[]; callFrame: { functionName: string; url: string } }[];
    samples: number[];
};
type RecordCount = { file: string; name: string; self: number; stack: number };

export function summarize(p: Profile, root = pathToFileURL(resolve(".")).href + "/") {
    const ids = new Map<number, RecordCount>();
    const records = new Map<string, RecordCount>();
    const parent = new Map<number, number>();
    assert.ok(p.samples.length > 0 && p.endTime >= p.startTime);
    for (const { id, children, callFrame } of p.nodes) {
        assert.ok(!ids.has(id));
        for (const child of children ?? []) {
            assert.ok(!parent.has(child));
            parent.set(child, id);
        }
        const { functionName, url } = callFrame;
        const path = url.startsWith(root) ? url.slice(root.length).split(/[?#]/)[0] : "";
        const local = /^(?:src|tests|kernel\/dist)\/[\w./-]+\.(?:ts|m?js)$/.test(path) && !path.includes("..");
        const builtin = /^node:[\w/.-]+$/.test(url);
        const file = local ? path : builtin ? url : "(other)";
        const name = (local || builtin) && /^[\w.$<>-]+$/.test(functionName) ? functionName
            : !url && ["(idle)", "(root)", "(garbage collector)", "(program)"].includes(functionName) ? functionName
            : "(anonymous)";
        const key = file + ":" + name;
        const row = records.get(key) ?? { file, name, self: 0, stack: 0 };
        records.set(key, row);
        ids.set(id, row);
    }

    // Validate the tree once, then charge a sample to each distinct
    // function on the sampled path, regardless of recursive depth.
    const paths = new Map<number, RecordCount[]>();
    assert.equal(parent.size, ids.size - 1);
    for (const child of parent.keys()) assert.ok(ids.has(child));
    for (const id of ids.keys()) {
        const visited = new Set<number>();
        const stack = new Set<RecordCount>();
        for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) {
            assert.ok(!visited.has(at));
            visited.add(at);
            stack.add(ids.get(at)!);
        }
        paths.set(id, [...stack]);
    }

    let idle = 0;
    for (const sample of p.samples) {
        const leaf = ids.get(sample);
        assert.ok(leaf);
        if (leaf.name === "(idle)") {
            idle++;
            continue;
        }
        leaf.self++;
        for (const row of paths.get(sample)!) row.stack++;
    }
    const rows = [...records.values()].filter((r) => r.stack > 0);
    const bySelf = (a: RecordCount, b: RecordCount) => b.self - a.self || b.stack - a.stack;
    const project = rows.filter((r) => !r.file.startsWith("node:") && r.file !== "(other)");
    return {
        durationMs: (p.endTime - p.startTime) / 1000,
        samples: p.samples.length,
        idle,
        busy: p.samples.length - idle,
        envelope: project.filter((r) => r.file === "src/server/envelope.ts").sort(bySelf),
        hottest: rows.sort(bySelf).slice(0, 30),
        project: project.sort((a, b) => b.stack - a.stack || bySelf(a, b)).slice(0, 40),
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const raw = readFileSync(process.argv[2]);
    const sha256 = createHash("sha256").update(raw).digest("hex");
    const report = summarize(JSON.parse(raw.toString("utf8")));
    process.stdout.write(JSON.stringify({ sha256, ...report }, null, 2) + "\n");
}
