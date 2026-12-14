// Run from the repository root with tsx and audit/preload-local.mjs.
// This synthetic CPU test includes no SQLite, client, network or model time.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { egressReplay, type EgressOp } from "../src/storage/egress-state.js";

const source = createHash("sha256").update(readFileSync("src/storage/egress-state.ts")).digest("hex");
function workload(count: number) {
    const ops: EgressOp[] = Array.from({ length: count }, (_, i) => ({
        type: "I", rid: i + 1, msgid: "row" + i, after: i || null,
        tokens: 10, typeTag: "text", bytes: "text" + i,
    }));
    const elapsed: number[] = [];
    let digest = "";
    for (let k = 0; k < 8; k++) {
        const start = performance.now();
        const view = egressReplay([], ops);
        elapsed.push(performance.now() - start);
        assert.equal(view.length, count);
        for (let i = 0; i < count; i++) {
            assert.equal(view[i].rid, i + 1);
            assert.equal(view[i].msgid, "row" + i);
            assert.equal(view[i].bytes, "text" + i);
        }
        const current = createHash("sha256").update(JSON.stringify(view)).digest("hex");
        if (k) assert.equal(current, digest);
        digest = current;
    }
    const ordered = elapsed.slice(1).sort((a, b) => a - b);
    return { count, digest, firstMs: elapsed[0], warmMs: elapsed.slice(1), medianMs: ordered[3] };
}
const results = [1000, 5000, 10000].map(workload);
process.stdout.write(JSON.stringify({ node: process.version, os: process.platform, arch: process.arch, source, results }, null, 2) + "\n");
