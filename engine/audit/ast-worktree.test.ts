import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

test("local caller evidence matches the pinned Git object in byte and line coordinates", () => {
    const data = JSON.parse(readFileSync("audit/ast-worktree.json", "utf8"));
    assert.match(data.snapshot.commit, /^[a-f0-9]{40}$/);
    const path = "src/bc2/retrieval/hybrid-search.ts";
    const blob = execFileSync("git", ["show", data.snapshot.commit + ":" + path], {
        env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    });
    const variants = [blob, Buffer.from(blob.toString("utf8").replace(/\r?\n/g, "\r\n"))];
    assert.equal(data.evidence.length, 4);
    for (const item of data.evidence) {
        const sha = (text: Uint8Array) => createHash("sha256").update(text).digest("hex");
        const file = variants.find((v) => sha(v.subarray(item.startByte, item.endByte)) === item.sha256);
        assert.ok(file);
        const body = file.subarray(item.startByte, item.endByte);
        assert.ok(body.includes(item.symbol + "("));
        assert.equal(item.pages, Math.ceil(body.length / 16384));
        const line = (byte: number) => file.subarray(0, byte).toString().split("\n").length;
        assert.equal(
            item.citation,
            "bc2/" + path + "@" + data.snapshot.commit + ":L" + line(item.startByte) + "-L" + line(item.endByte - 1),
        );
    }
});
