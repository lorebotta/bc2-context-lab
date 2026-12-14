import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";

test("the pinned binary manifest is complete and binds every provenance entry to the same Git blob", () => {
    const rows = readdirSync("audit/ledger").flatMap((f) =>
        readFileSync("audit/ledger/" + f, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
    );
    const byPath = new Map(rows.map((row) => [row.path, row]));
    const pending = new Map(rows.filter((r) => r.lines === null).map((r) => [r.path, r]));
    const report = JSON.parse(readFileSync("audit/binary-manifest.json", "utf8"));
    assert.equal(report.pin, "935d3ae3255da49070e7916de7e779a2847b4fe7");
    assert.equal(report.entries.length, 43);
    const objects: string[] = [];
    for (const entry of report.entries) {
        const row = pending.get(entry.path);
        assert.ok(row);
        pending.delete(entry.path);
        assert.equal(entry.sha256, row.sha256);
        assert.equal(entry.oid, row.oid);
        assert.match(entry.commit, /^[a-f0-9]{40}$/);
        objects.push(entry.commit + ":" + entry.path);
        if (entry.related) {
            assert.ok(byPath.has(entry.related));
            assert.equal(entry.relatedOid, byPath.get(entry.related).oid);
        }
        if (entry.kind === "png") {
            assert.ok(entry.width > 0 && entry.height > 0 && entry.chunks >= 3);
            assert.ok(entry.path.endsWith(".png"));
        } else if (entry.kind === "sqlite") {
            assert.equal(entry.pages * entry.pageSize, row.bytes);
            assert.ok(entry.path.endsWith(".db"));
        } else {
            assert.equal(entry.kind, "BILIZSTD1");
            assert.equal(entry.formatVersion, 1);
            assert.equal(entry.related, "scripts/update-storage-corpus.ts");
        }
    }
    assert.equal(pending.size, 0);
    const hashes = execFileSync("git", ["cat-file", "--batch-check=%(objectname)"], {
        input: objects.join("\n") + "\n",
        encoding: "utf8",
    })
        .trim()
        .split(/\r?\n/);
    assert.deepEqual(
        hashes,
        report.entries.map((entry: { oid: string }) => entry.oid),
    );
});
