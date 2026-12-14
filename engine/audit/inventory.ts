import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import { strict as assert } from "node:assert";
import ts from "typescript";

const pin = "935d3ae3255da49070e7916de7e779a2847b4fe7";
const tree = execFileSync("git", ["ls-tree", "-r", "-l", "-z", pin]).toString().split("\0");
assert.equal(tree.pop(), "");
const entries = tree.map(line => {
    const [meta, path] = line.split("\t");
    const [mode, kind, oid, size] = meta.trim().split(/\s+/);
    assert.equal(kind, "blob");
    return {path, mode, oid, bytes: Number(size)};
});
const batch = execFileSync("git", ["cat-file", "--batch"], {
    input: entries.map(e => e.oid + "\n").join(""), maxBuffer: 100 * 1024 ** 2,
});
let offset = 0;
// Package resolution at this pin is explicit. Both local packages build
// their src/*/index.ts entries into dist/*/index.js. Do not load either
// workspace, its build configuration or a potentially different node_modules.
const localEntries = new Map([
    ["acp-kernel", "kernel/src/index.ts"],
    ["acp-kernel/wire", "kernel/src/wire/index.ts"],
    ["acp-kernel/panel", "kernel/src/panel/index.ts"],
    ["acp-kernel/persist", "kernel/src/persist/index.ts"],
    ["billion-context-pi-subagents", "pi-subagents/src/index.ts"],
]);
const dependents = new Map<string, Set<string>>();
const rows = entries.map(e => {
    const end = batch.indexOf(10, offset);
    assert.equal(batch.toString("ascii", offset, end), [e.oid, "blob", e.bytes].join(" "));
    const buf = batch.subarray(end + 1, end + 1 + e.bytes);
    offset = end + 2 + e.bytes;
    assert.equal(batch[offset-1], 10);
    assert.equal(createHash("sha1").update("blob " + e.bytes + "\0").update(buf).digest("hex"), e.oid);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const source = buf.toString("utf8");
    const text = !buf.includes(0) && Buffer.from(source).equals(buf);
    const lines = text ? (source.match(/\n/g)?.length ?? 0) + Number(!!source && !source.endsWith("\n")) : null;
    const imports = text && /\.[cm]?[jt]sx?$/.test(e.path)
        ? ts.preProcessFile(source, true, true).importedFiles.map(f => f.fileName) : [];
    for (const spec of imports) {
        const target = spec.startsWith(".")
            ? posix.join(posix.dirname(e.path), spec).replace(/\.js$/, ".ts")
            : localEntries.get(spec);
        if (!target) continue;
        if (!dependents.has(target)) dependents.set(target, new Set());
        dependents.get(target)!.add(e.path);
    }
    const group = e.path.includes("/") ? e.path.split("/")[0] : "_root";
    return {...e, sha256, lines, imports, group};
});
assert.equal(offset, batch.length);
const reviews: {path:string;oid:string;intervals:number[][]}[] = JSON.parse(readFileSync("audit/reviews.json", "utf8"));
const inspected = new Map(reviews.map(review => {
    assert.equal(entries.find(e => e.path === review.path)?.oid, review.oid, "stale review: " + review.path);
    return [review.path, review.intervals] as const;
}));
assert.equal(inspected.size, reviews.length);
mkdirSync("audit/ledger", {recursive: true});
for (const group of new Set(rows.map(r => r.group))) {
    const records = rows.filter(r => r.group === group).map(({group, ...r}) => JSON.stringify({
        ...r, directTests: [...(dependents.get(r.path) ?? [])].filter(p => p.includes(".test.")),
        reviewed: inspected.get(r.path) ?? [], method: r.lines === null ? "git-hash" : "git-hash+utf8+line-count",
    }));
    writeFileSync("audit/ledger/" + group + ".jsonl", records.join("\n") + "\n");
}
