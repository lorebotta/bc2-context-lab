import { openContextIndex } from "../dist/index.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpus } from "node:os";
import { readFileSync, writeFileSync } from "node:fs";

const digest = (value) => createHash("sha256").update(value).digest("hex");
function ok(result) {
    assert.ok(result.ok, result.code);
    return result.value;
}
async function trial(project, names, starts, until, target, negative, padding) {
    const texts = names.map((value, i) => Buffer.from(project + " " + value + " " + "detail ".repeat(padding) + " ✓"));
    const ledger = texts.map((bytes, i) => ({
        originRef: "m" + (i + 1),
        sha256: digest(bytes),
        recordedAt: 100 + i,
        action: ["assert", "transition", "transition", "assert", "assert", "retract", "assert"][i],
        target: [null, 1, 2, null, null, target, null][i],
    }));
    let reads = 0;
    const index = openContextIndex({
        authorize: () => ({ principalId: "reader", scopeId: project, sessionId: "shared", version: 1 }),
        async readSource(s, originRef) {
            reads++;
            const seq = Number(originRef.slice(1));
            return { ...s, originRef, seq, occurredAt: 55, visibility: "indexable", bytes: texts[seq - 1] };
        },
        localTokenizer: { revision: "bytes", count: (text) => ({ revision: "bytes", upper: Buffer.byteLength(text) }) },
        localClaims: {
            version: "fixture-v1",
            history: () => ledger,
            describe(_s, { seq, sha256 }) {
                if (seq === 6) return null;
                return {
                    sha256,
                    source: seq === 4 ? "observer" : "owner",
                    subject: project,
                    predicate: "uses",
                    object: "option" + (seq === 7 ? negative : seq),
                    kind: "observation",
                    exclusive: true,
                    negative: seq === 7,
                    validity:
                        seq === 5
                            ? null
                            : { from: starts[seq === 7 ? negative - 1 : seq - 1], until: seq === 4 ? until : null },
                };
            },
        },
    });
    try {
        const writes = [],
            rows = [];
        for (const { originRef } of ledger) {
            const start = performance.now();
            ok(await index.ingest({ originRef }));
            writes.push(Math.round(1000 * (performance.now() - start)));
        }
        async function sample(k, asOf) {
            reads = 0;
            const cpu = process.cpuUsage(),
                start = performance.now();
            const result = ok(await index.queryClaims({ revision: 7, asOf, knownAt: 99 + k, maxTokens: 65536 }));
            const wall = Math.round(1000 * (performance.now() - start)),
                elapsed = process.cpuUsage(cpu);
            const measured = {
                wall,
                cpu: elapsed.user + elapsed.system,
                rss: process.memoryUsage().rss,
                reads,
                bytes: result.bytes,
            };
            assert.equal(result.tokens.upper, Buffer.byteLength(result.json));
            const { facts, unknown, withdrawals, authority } = JSON.parse(result.json);
            assert.equal(authority, "data");
            let cited = 0;
            for (const item of [...facts, ...unknown, ...withdrawals]) {
                if (item.text !== undefined) assert.equal(item.text, texts[item.support.seq - 1].toString());
                for (const receipt of [item.support, item.closedBy, item.replaces].filter(Boolean)) {
                    const { seq, ref, sha256, recordedAt } = receipt;
                    assert.ok(seq <= k);
                    assert.equal(recordedAt, ledger[seq - 1].recordedAt);
                    assert.equal(sha256, ledger[seq - 1].sha256);
                    const page = ok(await index.loadBookmark({ ref, revision: 7 }));
                    assert.equal(page.nextByte, null);
                    assert.deepEqual(Buffer.from(page.bytes), texts[seq - 1]);
                    cited++;
                }
            }
            return {
                ids: facts.map((f) => f.support.seq),
                edges: facts.map((f) => f.conflicts),
                status: facts.map((f) => f.status),
                unknown: unknown.map((f) => f.support.seq),
                withdrawn: withdrawals.map((f) => f.target),
                cited,
                ...measured,
            };
        }
        for (let k = 0; k <= 7; k++)
            for (const asOf of [0, 10, 19, 20, 29, 30, 39, 40]) {
                const first = rows.length % 2 ? "latest" : "history";
                const a = await sample(first === "latest" ? 7 : k, asOf);
                const b = await sample(first === "latest" ? k : 7, asOf);
                rows.push({
                    cuts: [k, asOf],
                    first,
                    history: first === "history" ? a : b,
                    latest: first === "latest" ? a : b,
                });
            }
        return { project, bytes: texts.map((t) => t.length), writes, rows };
    } finally {
        index.close();
    }
}
const sessions = [
    await trial(
        "db",
        ["Mongo", "Postgres", "Postgres18", "SQLite", "undated", "withdraw SQLite", "not Postgres18"],
        [10, 20, 30, 30],
        40,
        4,
        3,
        0,
    ),
    await trial(
        "region",
        ["Paris", "Rome", "Bern", "Oslo", "unknown", "withdraw Bern", "not Rome"],
        [10, 10, 20, 10],
        30,
        3,
        2,
        45,
    ),
    await trial(
        "color",
        ["oro", "blu", "verde", "rosa", "senza data", "ritira rosa", "non blu"],
        [20, 30, 40, 10],
        40,
        4,
        2,
        420,
    ),
];
const source = digest(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n"));
const header = { platform: process.platform, node: process.version, cpu: cpus()[0]?.model, source };
const content = sessions.map(
    ({ rows, ...metadata }) =>
        JSON.stringify(metadata).slice(0, -1) +
        ',"rows":[\n' +
        rows.map((row) => JSON.stringify(row)).join(",\n") +
        "\n]}",
);
writeFileSync(
    "audit/claim-history.json",
    JSON.stringify(header).slice(0, -1) + ',"sessions":[\n' + content.join(",\n") + "\n]}\n",
);
