// Exact repetition in one session, measured through the packaged API.
// "Expanded" is an accounting reference, not a second implementation.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { openContextIndex } from "../dist/index.js";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const ok = (result) => {
    assert.equal(result.ok, true, result.code);
    return result.value;
};
async function trial(mode, copies, characters) {
    const bytes = Buffer.from("evidence " + "界".repeat(characters) + " 🦀");
    const index = openContextIndex({
        localConsolidation: mode === "exact" ? "exact" : undefined,
        authorize: () => ({ principalId: "p", scopeId: "a", sessionId: "s", version: 1 }),
        async readSource(s, originRef) {
            const seq = Number(originRef.slice(1));
            return { ...s, originRef, seq, occurredAt: 1000 + seq, visibility: "indexable", bytes };
        },
        localTokenizer: { revision: "bytes", count: (text) => ({ revision: "bytes", upper: Buffer.byteLength(text) }) },
    });
    try {
        for (let i = 1; i <= copies; i++) ok(await index.ingest({ originRef: "m" + i }));
        const times = [];
        let output;
        for (let i = 0; i < 11; i++) {
            const start = performance.now();
            const result = await index.pack({ query: "evidence", mode: "adaptive", maxTokens: 65536 });
            const elapsed = performance.now() - start;
            const packed = ok(result);
            assert.equal(packed.count, 1);
            assert.equal(packed.tokens.upper, packed.bytes);
            assert.equal(result.incomplete, undefined);
            if (i) {
                times.push(elapsed);
                assert.equal(packed.json, output.json);
            } else output = packed;
        }
        const data = JSON.parse(output.json);
        const [{ occurrences, ...entry }] = data.evidence;
        assert.equal(entry.text, bytes.toString());
        const refs = occurrences ?? [{ ref: entry.ref }];
        assert.equal(refs.length, mode === "exact" ? copies : 1);
        assert.equal(new Set(refs.map((o) => o.ref)).size, refs.length);
        for (const [i, o] of refs.entries()) {
            if (occurrences) {
                assert.equal(o.seq, i + 1);
                assert.equal(o.occurredAt, o.seq + 1000);
            }
            const page = ok(await index.load({ ref: o.ref, revision: data.revision }));
            assert.deepEqual(Buffer.from(page.bytes), bytes);
        }
        const expanded = occurrences
            ? Buffer.byteLength(JSON.stringify({ ...data, evidence: occurrences.map((o) => ({ ...entry, ...o })) }))
            : null;
        return {
            mode,
            copies,
            characters,
            bytes: output.bytes,
            expanded,
            verified: refs.length,
            hash: digest(output.json),
            times,
        };
    } finally {
        index.close();
    }
}
const trials = [];
for (const chars of [8, 300])
    for (const copies of [2, 8, 20]) {
        const a = await trial("default", copies, chars);
        const b = await trial("exact", copies, chars);
        trials.push(a, b);
        process.stdout.write(JSON.stringify([chars, copies, a.bytes, b.bytes, b.expanded]) + "\n");
    }
const result = {
    source: digest(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n")),
    node: process.version,
    platform: process.platform,
    trials,
};
writeFileSync("audit/consolidation.json", JSON.stringify(result, null, 2) + "\n");
