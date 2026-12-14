// Read-only view of the local pin audit. No source, package or Git hook is executed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";

const pin = "935d3ae3255da49070e7916de7e779a2847b4fe7";
type BlobId = { path: string; oid: string };
type Row = BlobId & {
    sha256: string; bytes: number; mode: string; method: string;
    lines: number | null; imports: string[]; directTests: string[]; reviewed: number[][];
};
type Review = BlobId & {
    intervals: number[][]; responsibility: string; invariant: string; risk: string; test: string;
};
type Binary = BlobId & { sha256: string; kind: string; commit: string };

export function gaps(lines: number, reviewed: number[][]): number[][] {
    assert.ok(Number.isSafeInteger(lines) && lines >= 0);
    const missing: number[][] = [];
    let next = 1;
    for (const interval of reviewed) {
        const [start, end] = interval;
        assert.ok(interval.length === 2 && interval.every(Number.isSafeInteger)
            && start >= next && end >= start && end <= lines);
        if (start > next) missing.push([next, start - 1]);
        next = end + 1;
    }
    if (next <= lines) missing.push([next, lines]);
    return missing;
}

// Prompts for the unread ranges. A path or import alone proves no behavior.
const prompts: [RegExp, string][] = [
    [/(^|\/)(LICENSE|NOTICE|package(-lock)?\.json)$/, "Check package identity, redistribution terms and pinned sources."],
    [/^(\.github|scripts|tools)\/|^Dockerfile$/, "Check privileges, credentials, subprocesses and writes outside the workspace."],
    [/^(proof|verif)\//, "Match assumptions, solver limits and properties to the implemented invariant."],
    [/^tests\/(fixtures|golden)\//, "Check origin, redaction and byte fidelity of the fixture."],
    [/(^|\/)tests\/|\.test\./, "Check isolation, negative cases, teardown and whether a skipped assertion can pass."],
    [/^kernel\/src\/wire\//, "Verify tool pairing, roles, protected fields and lossless wire conversion."],
    [/^kernel\/src\/persist\/|^src\/(storage|snapshot)\//, "Check durable identity, atomic writes, stale snapshots and recovery."],
    [/^kernel\//, "Check purity, deterministic bounds and preservation of original content."],
    [/^src\/(server\/|preflight|compress|marker\/)/, "Check final payload size, termination, ordering, identity and replay."],
    [/^src\/(agent|loop)\/|^pi-subagents\/|plugin|^commands\//, "Check authority, project isolation, cancellation and hook lifetime."],
    [/^src\/(log|debug|trac)/, "Check redaction, data lifetime and access to logs and diagnostics."],
    [/^src\//, "Trace external inputs, permissions, side effects and failure paths."],
    [/^(benchmarks|gate-reports|paper)\//, "Check provenance, units, exclusions and comparability of runs."],
    [/\.(md|html|txt)$/, "Check claims, examples, attribution and safe defaults against the pin."],
];
const signals: [RegExp, string][] = [
    [/^fs(\/promises)?$/, "filesystem"],
    [/^(sqlite|bun:sqlite|better-sqlite3|mysql2\/promise)$/, "database"],
    [/^(http|https|http2|net|tls|dns(\/promises)?|dgram|undici|ws)$/, "network"],
    [/^child_process$/, "subprocess"],
    [/^worker_threads$/, "worker"],
    [/^(vm|module)$/, "code-loading"],
];

function index<T extends BlobId>(entries: T[]) {
    const byPath = new Map(entries.map(e => [e.path, e]));
    assert.equal(byPath.size, entries.length, "duplicate path");
    return byPath;
}

export function evidenceAtPin() {
    const manifest = JSON.parse(readFileSync("audit/binary-manifest.json", "utf8"));
    assert.equal(manifest.pin, pin);
    const binaries = index<Binary>(manifest.entries);
    const reviews = index<Review>(JSON.parse(readFileSync("audit/reviews.json", "utf8")));
    const rows = readdirSync("audit/ledger").sort().flatMap(name => {
        return readFileSync("audit/ledger/" + name, "utf8").trimEnd().split("\n").map(line => {
            const row = JSON.parse(line) as Row;
            const group = row.path.includes("/") ? row.path.split("/")[0] : "_root";
            assert.equal(name, group + ".jsonl", row.path);
            assert.match(row.oid, /^[a-f0-9]{40}$/);
            assert.match(row.sha256, /^[a-f0-9]{64}$/);
            const review = reviews.get(row.path) ?? null;
            const binary = binaries.get(row.path) ?? null;
            assert.equal(row.lines === null, binary !== null, row.path);
            assert.deepEqual(row.reviewed, review?.intervals ?? [], row.path);
            if (review) {
                assert.equal(review.oid, row.oid, row.path);
                assert.ok(review.intervals.length && !binary, row.path);
                for (const field of [review.invariant, review.responsibility, review.test, review.risk])
                    assert.ok(field.trim(), row.path);
                reviews.delete(row.path);
            }
            if (binary) {
                assert.equal(binary.oid, row.oid, row.path);
                assert.equal(binary.sha256, row.sha256, row.path);
                binaries.delete(row.path);
            }
            const missing = row.lines === null ? null : gaps(row.lines, row.reviewed);
            const status = binary ? "binary" : !review ? "unread" : missing?.length ? "partial" : "read";
            const imports = [...new Set(row.imports)].sort();
            const modules = imports.map(spec => spec.replace(/^node:/, ""));
            return {
                pin, group, ...row, imports, status, missing, review, binary,
                signals: signals.filter(([re]) => modules.some(m => re.test(m))).map(([, label]) => label),
                checklist: missing?.length ? prompts.find(([re]) => re.test(row.path))?.[1]
                    ?? "Check ownership, dependencies, generated content and deployment effects." : null,
            };
        });
    });
    assert.equal(reviews.size + binaries.size, 0, "orphan review or binary");
    const paths = index(rows);
    for (const row of rows) {
        assert.equal(new Set(row.directTests).size, row.directTests.length, row.path);
        assert.ok(row.directTests.every(t => paths.has(t)), row.path);
    }
    return rows;
}

type Evidence = ReturnType<typeof evidenceAtPin>;

export function filesFor(rows: Evidence, args: string[]) {
    const [option, selector] = args;
    assert.ok(args.length === 2 && (option === "--file" || option === "--group"), "use --summary, --file PATH or --group NAME");
    const selected = rows.filter(row => (option === "--file" ? row.path : row.group) === selector);
    assert.ok(selected.length, "unknown pin selector");
    return selected;
}

function stats(rows: Evidence) {
    const hash = createHash("sha256");
    let lines = 0, missing = 0, directLinks = 0;
    for (const row of rows) {
        hash.update(JSON.stringify(row) + "\n");
        lines += row.lines ?? 0;
        for (const [a, b] of row.missing ?? []) missing += b - a + 1;
        directLinks += row.directTests.length;
    }
    const count = (status: string) => rows.filter(r => r.status === status).length;
    return {
        files: rows.length, binary: count("binary"), read: count("read"), partial: count("partial"),
        unread: count("unread"), lines, inspected: lines - missing, missing, directLinks,
        digest: hash.digest("hex"),
    };
}

export function summarize(rows: Evidence) {
    const sorted = rows.slice().sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const groups = [...new Set(sorted.map(row => row.group))].sort().map(group =>
        ({group, ...stats(sorted.filter(row => row.group === group))}));
    return {pin, total: stats(sorted), groups};
}

if (import.meta.main) {
    const args = process.argv.slice(2);
    const rows = evidenceAtPin();
    if (args.length === 1 && args[0] === "--summary") console.log(JSON.stringify(summarize(rows), null, 2));
    else for (const row of filesFor(rows, args)) console.log(JSON.stringify(row));
}
