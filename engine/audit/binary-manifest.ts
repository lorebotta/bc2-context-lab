// Read pinned data only. Do not execute generators, decode images or open
// session databases. Bind the latest path-changing commit to its object.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { crc32 } from "node:zlib";

const pin = "935d3ae3255da49070e7916de7e779a2847b4fe7";
const rows = readdirSync("audit/ledger").flatMap((f) =>
    readFileSync("audit/ledger/" + f, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
);
const byPath = new Map(rows.map((row) => [row.path, row]));
function blob(oid: string) {
    return execFileSync("git", ["cat-file", "blob", oid], { maxBuffer: 24 * 1024 ** 2 });
}
function png(data: Buffer) {
    assert.equal(data.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    let offset = 8,
        chunks = 0,
        width = 0,
        height = 0,
        hasData = false;
    while (offset < data.length) {
        assert.ok(offset + 12 <= data.length);
        const length = data.readUInt32BE(offset);
        const end = offset + 8 + length;
        assert.ok(end + 4 <= data.length);
        const type = data.toString("latin1", offset + 4, offset + 8);
        assert.equal(crc32(data.subarray(offset + 4, end)), data.readUInt32BE(end));
        if (!chunks) {
            assert.equal(type, "IHDR");
            assert.equal(length, 13);
            width = data.readUInt32BE(offset + 8);
            height = data.readUInt32BE(offset + 12);
            assert.ok(width > 0 && height > 0);
        } else assert.notEqual(type, "IHDR");
        chunks++;
        offset = end + 4;
        if (type === "IDAT") hasData = true;
        if (type === "IEND") {
            assert.equal(length, 0);
            assert.equal(offset, data.length);
            assert.ok(hasData);
            return { kind: "png", width, height, chunks };
        }
    }
    assert.fail("incomplete PNG");
}
function inspect(path: string, data: Buffer) {
    if (path.endsWith(".png")) {
        const sibling = path.slice(0, -4) + ".svg";
        const generator = "paper/figures/make-figures.py";
        let related: string | undefined;
        if (byPath.has(sibling)) related = sibling;
        if (path.startsWith("paper/figures/") && blob(byPath.get(generator).oid).includes(path.split("/").at(-1)!))
            related = generator;
        return { ...png(data), related, relatedOid: related ? byPath.get(related).oid : undefined };
    }
    if (path.endsWith(".db")) {
        assert.equal(data.toString("latin1", 0, 16), "SQLite format 3\0");
        const size = data.readUInt16BE(16);
        const pageSize = size === 1 ? 65536 : size;
        const pages = data.readUInt32BE(28);
        assert.ok(pageSize >= 512 && (pageSize & (pageSize - 1)) === 0);
        assert.equal(pageSize * pages, data.length);
        return { kind: "sqlite", pageSize, pages };
    }
    assert.ok(path.startsWith("tests/golden/storage-corpus/zstd/"));
    assert.equal(data.toString("latin1", 0, 9), "BILIZSTD1");
    assert.equal(data[9], 1);
    assert.equal(data[10], 1);
    assert.equal(data.readUInt32LE(11), 0xfd2fb528);
    const related = "scripts/update-storage-corpus.ts";
    const relatedOid = byPath.get(related).oid;
    assert.ok(blob(relatedOid).includes('writeAndPin("zstd"'));
    return { kind: "BILIZSTD1", formatVersion: data[9], mode: "zstd", related, relatedOid };
}

const entries = rows
    .filter((row) => row.lines === null)
    .map(({ path, sha256, oid, bytes }) => {
        const data = blob(oid);
        assert.equal(data.length, bytes);
        assert.equal(createHash("sha256").update(data).digest("hex"), sha256);
        const commit = execFileSync("git", ["log", "-1", "--format=%H", pin, "--", path], { encoding: "utf8" }).trim();
        assert.match(commit, /^[a-f0-9]{40}$/);
        return { path, oid, sha256, commit, ...inspect(path, data) };
    });
writeFileSync("audit/binary-manifest.json", JSON.stringify({ pin, entries }, null, 2) + "\n");
