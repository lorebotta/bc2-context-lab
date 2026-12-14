import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";

const pin = "935d3ae3255da49070e7916de7e779a2847b4fe7";
type RecordAtPin = {
    path: string; oid: string; mode: string; lines: number | null; bytes: number;
    sha256: string; imports: string[]; directTests: string[];
};
const records: RecordAtPin[] = readdirSync("audit/ledger").flatMap(name => {
    return readFileSync("audit/ledger/" + name, "utf8").trimEnd().split("\n").map(line => {
        const row = JSON.parse(line) as RecordAtPin;
        const group = row.path.includes("/") ? row.path.split("/")[0] : "_root";
        assert.equal(name, group + ".jsonl", row.path);
        return row;
    });
});
const byPath = new Map(records.map(row => [row.path, row]));

test("pin links include local package imports and count each test file once", t => {
    const root = JSON.parse(execFileSync("git", ["show", pin + ":package.json"], { encoding: "utf8" }));
    const exports = new Map<string, string>();
    for (const [name, dep] of Object.entries(root.devDependencies)) {
        if (typeof dep !== "string" || !dep.startsWith("file:./")) continue;
        const dir = dep.slice(7);
        const pkg = JSON.parse(execFileSync("git", ["show", pin + ":" + dir + "/package.json"], { encoding: "utf8" }));
        assert.equal(pkg.name, name);
        for (const subpath of Object.keys(pkg.exports)) {
            const key = name + subpath.slice(1);
            const target = posix.join(dir, "src", subpath, "index.ts");
            assert.ok(byPath.has(target), target);
            exports.set(key, target);
        }
    }
    assert.equal(exports.size, 5);
    const example = "tests/adapter-google.test.ts";
    assert.ok(byPath.get("kernel/src/wire/index.ts")!.directTests.includes(example), example);
    const expected = new Map<string, Set<string>>();
    for (const row of records) {
        if (!row.path.includes(".test.")) continue;
        for (const spec of row.imports) {
            const target = exports.get(spec) ?? (spec.startsWith(".")
                ? posix.join(posix.dirname(row.path), spec).replace(/\.js$/, ".ts") : undefined);
            if (!target) continue;
            assert.ok(byPath.has(target), row.path + " -> " + target);
            if (!expected.has(target)) expected.set(target, new Set());
            expected.get(target)!.add(row.path);
        }
    }
    let links = 0;
    for (const row of records) {
        const wanted = expected.get(row.path) ?? new Set<string>();
        assert.equal(row.directTests.length, wanted.size, row.path);
        assert.deepEqual(new Set(row.directTests), wanted, row.path);
        links += wanted.size;
    }
    t.diagnostic(JSON.stringify({ linkedFiles: expected.size, links }));
});

test("ledger contents match every original Git object without checkout conversion", t => {
    const tree = execFileSync("git", ["ls-tree", "-r", "-z", pin]).toString("utf8").split("\0");
    assert.equal(tree.pop(), "");
    assert.equal(byPath.size, records.length);
    assert.equal(tree.length, records.length);
    const ids = tree.map(line => {
        const [meta, path] = line.split("\t");
        const row = byPath.get(path);
        assert.ok(row, path);
        assert.equal(meta, row.mode + " blob " + row.oid, path);
        return row.oid;
    });
    const batch = execFileSync("git", ["cat-file", "--batch"], {
        input: ids.join("\n") + "\n", maxBuffer: 100 * 1024 ** 2,
    });
    let offset = 0;
    for (const line of tree) {
        const path = line.split("\t")[1]!;
        const row = byPath.get(path)!;
        const end = batch.indexOf(10, offset);
        assert.ok(end > offset);
        assert.equal(batch.toString("ascii", offset, end), row.oid + " blob " + row.bytes, path);
        const body = batch.subarray(end + 1, end + 1 + row.bytes);
        assert.equal(createHash("sha256").update(body).digest("hex"), row.sha256, path);
        const isText = !body.includes(0) && Buffer.from(body.toString("utf8")).equals(body);
        const lines = isText ? body.toString("utf8").split("\n").length - Number(!body.length || body.at(-1) === 10) : null;
        assert.equal(row.lines, lines, path);
        offset = end + row.bytes + 2;
        assert.equal(batch[offset - 1], 10);
    }
    assert.equal(offset, batch.length);
    t.diagnostic(JSON.stringify({ blobs: tree.length, unique: new Set(ids).size }));
});
