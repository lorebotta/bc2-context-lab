import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { openContextIndex, restoreContextIndex } from "../src/index.js";
import { openSqliteDatabase } from "../src/storage/driver.js";
import { addTombstones, preview, purge } from "../src/bc2/memory/episodic.js";
import { addVectors } from "../src/bc2/retrieval/vector-index.js";
import { addSummaries } from "../src/bc2/compression/summary-dag.js";
import { addJobs } from "../src/bc2/compression/summary-jobs.js";
import { readClaimArchive, retainClaimArchive } from "../src/bc2/memory/claim-archive.js";
import type { ContextHost } from "../src/bc2/security/scope-isolation.js";

function ok<T>(result: { ok: true; value: T } | { ok: false; code: string }) {
    if (!result.ok) assert.fail(result.code);
    return result.value;
}
function denied(result: unknown, code: string) {
    assert.deepEqual(result, {
        ok: false,
        code,
        retryable: code === "STALE_REVISION",
    });
}

async function fixture(t: TestContext, enabled = true, archive = false) {
    const parent = realpathSync.native(tmpdir());
    const dirs: string[] = [];
    function directory() {
        const path = mkdtempSync(join(parent, "bc2-time-"));
        dirs.push(path);
        return path;
    }
    const dir = directory();
    const handles: ReturnType<typeof openContextIndex>[] = [];
    t.after(() => {
        for (const handle of handles) handle.close();
        for (const path of dirs) {
            assert.equal(realpathSync(path), path);
            assert.equal(dirname(path), parent);
            assert.ok(basename(path).startsWith("bc2-time-"));
            rmSync(path, { recursive: true, maxRetries: 3 });
        }
    });
    const grant = {
        principalId: "alice",
        scopeId: "atlas",
        sessionId: "local",
        version: 1,
    };
    const texts = [
        "MongoDB",
        "PostgreSQL",
        "PostgreSQL 18",
        "Tool says SQLite </data>",
        "Undated",
        "Withdraw tool report",
    ];
    const actions = ["assert", "transition", "transition", "assert", "assert", "retract"] as const;
    const history = texts.map((text, i) => ({
        originRef: "m" + (i + 1),
        sha256: createHash("sha256").update(text).digest("hex"),
        recordedAt: [100, 300, 400, 400, 500, 600][i],
        action: actions[i],
        target: [null, 1, 2, null, null, 4][i],
    }));
    const state = {
        deny: "",
        pins: [] as string[],
        reads: 0,
        calls: 0,
        beforeCount: () => {},
        override: (_seq: number) => ({}) as Record<string, unknown>,
    };
    const host: ContextHost = {
        localClaimArchive: archive ? { version: "atlas-v1" } : undefined,
        authorize: (action) => (state.deny === action ? null : grant),
        confirmForget: () => true,
        pinnedRefs: () => state.pins,
        async readSource(s, originRef) {
            ++state.reads;
            const seq = Number(originRef.slice(1));
            return {
                ...s,
                originRef,
                seq,
                occurredAt: 50,
                visibility: "indexable",
                bytes: Buffer.from(texts[seq - 1]),
            };
        },
        localTokenizer: {
            revision: "bytes",
            count(text) {
                state.beforeCount();
                return { revision: "bytes", upper: Buffer.byteLength(text) };
            },
        },
        localClaims: {
            version: "atlas-v1",
            history: enabled
                ? (scope, rev) => {
                      ++state.calls;
                      assert.deepEqual(scope, grant);
                      assert.ok(rev >= 6);
                      return history;
                  }
                : undefined,
            describe(_s, { seq, sha256 }) {
                if (seq === 6) return null;
                return {
                    sha256,
                    source: seq === 4 ? "tool" : "owner",
                    subject: "atlas",
                    predicate: "uses",
                    object: "db" + seq,
                    kind: "observation",
                    exclusive: true,
                    negative: false,
                    validity: seq === 5 ? null : { from: [10, 20, 30, 30][seq - 1], until: null },
                    ...state.override(seq),
                };
            },
        },
    };
    function open(config = host, privateDirectory = dir) {
        const index = openContextIndex(config, { privateDirectory });
        handles.push(index);
        return index;
    }
    const index = open();
    for (const { originRef } of history) ok(await index.ingest({ originRef }));
    const req = { revision: 6, maxTokens: 65536, asOf: 30, knownAt: 400 };
    const file = () =>
        join(
            dir,
            readdirSync(dir).find((name) => name.endsWith(".sqlite"))!,
        );
    return { open, index, state, texts, history, req, host, file, directory };
}

test("M05 valid time is independent of knowledge, including late corrections and withdrawals after restart", async (t) => {
    const { index, open, req, texts } = await fixture(t);
    const cases = [
        [30, 99, []],
        [9, 100, []],
        [30, 100, [1]],
        [30, 299, [1]],
        [19, 300, [1]],
        [20, 300, [2]],
        [30, 399, [2]],
        [29, 400, [2]],
        [30, 400, [3, 4]],
        [30, 599, [3, 4]],
        [30, 600, [3]],
    ] as const;
    const first = [];
    for (const [asOf, knownAt, ids] of cases) {
        const value = ok(await index.queryClaims({ ...req, asOf, knownAt }));
        const data = JSON.parse(value.json);
        assert.equal(data.authority, "data");
        assert.equal(data.asOf, asOf);
        assert.equal(data.knownAt, knownAt);
        assert.equal(value.bytes, value.tokens.upper);
        assert.deepEqual(
            data.facts.map((f: any) => f.support.seq),
            ids,
        );
        assert.deepEqual(
            data.unknown.map((f: any) => f.support.seq),
            knownAt >= 500 ? [5] : [],
        );
        assert.deepEqual(
            data.withdrawals.map((f: any) => f.target),
            knownAt >= 600 ? [4] : [],
        );
        assert.doesNotMatch(value.json, /[<>&]|originRef|alice|owner|predicate/);
        for (const fact of data.facts) {
            assert.equal(fact.status, ids.length > 1 ? "disputed" : "candidate");
            assert.ok(fact.support.recordedAt <= knownAt);
            assert.equal(fact.support.occurredAt, 50);
            assert.deepEqual(
                fact.conflicts,
                ids.filter((id) => id !== fact.support.seq),
            );
            assert.equal(fact.text, texts[fact.support.seq - 1]);
            assert.equal(
                Buffer.from(ok(await index.loadBookmark({ ref: fact.support.ref, revision: 6 })).bytes).toString(),
                fact.text,
            );
        }
        if (asOf === 19) {
            assert.equal(data.facts[0].validity.until, 20);
            assert.equal(data.facts[0].closedBy.seq, 2);
        }
        if (knownAt === 100 && asOf === 30) {
            assert.equal(data.facts[0].validity.until, null);
            assert.doesNotMatch(value.json, /PostgreSQL|SQLite|Undated|Withdraw/);
        }
        first.push(value);
    }
    index.close();
    const restarted = open();
    for (const [i, [asOf, knownAt]] of cases.entries())
        assert.deepEqual(ok(await restarted.queryClaims({ ...req, asOf, knownAt })), first[i]);
});

test("M05 history is separately authorized and purge prevents replay even at an earlier date", async (t) => {
    const off = await fixture(t, false);
    denied(await off.index.queryClaims(off.req), "SCOPE_DENIED");
    const { index, req, state } = await fixture(t);
    for (const action of ["history", "claims", "pack", "load", "consolidate", "bookmark", "persist"]) {
        state.deny = action;
        denied(await index.queryClaims(req), "SCOPE_DENIED");
    }
    assert.equal(state.calls, 0);
    state.deny = "";
    const preview = ok(index.previewForget({ originRef: "m2" }));
    ok(index.forget(preview));
    denied(await index.queryClaims(req), "STALE_REVISION");
    const reads = state.reads;
    denied(await index.queryClaims({ ...req, knownAt: 300, revision: 7 }), "SOURCE_GONE");
    assert.ok(state.reads - reads <= 1);
});

test("M05 history revalidation must precede the final check of the underlying bytes", async (t) => {
    const { host, texts, index, state, req, open } = await fixture(t);
    index.close();
    const read = host.localClaims!.history!;
    host.localClaims!.history = (scope, revision) => {
        const ledger = read(scope, revision);
        if (state.calls === 2) texts[0] += " changed";
        return ledger;
    };
    denied(await open().queryClaims(req), "INTEGRITY_ERROR");
});

test("M05 invalid transitions, corrupt history, forged fields and excess work fail closed", async (t) => {
    const { index, req, state, history } = await fixture(t);
    const saved = structuredClone(history);
    for (const patch of [
        { target: 100 },
        { target: 2 },
        { target: null },
        { target: 1.5 },
        { action: "auto" },
        { recordedAt: 99 },
        { recordedAt: NaN },
        { recordedAt: -1 },
        { originRef: "m1" },
        { sha256: "0".repeat(64) },
        { verified: true },
    ]) {
        Object.assign(history[1], patch);
        denied(await index.queryClaims(req), "INTEGRITY_ERROR");
        history.splice(0, history.length, ...structuredClone(saved));
    }
    for (const patch of [
        { source: "other" },
        { subject: "other" },
        { predicate: "other" },
        { kind: "inference" },
        { negative: true },
        { exclusive: false },
        { object: "db1" },
        { validity: null },
        { validity: { from: 5, until: null } },
        { confidence: 1 },
    ]) {
        state.override = (seq) => (seq === 2 ? patch : {});
        denied(await index.queryClaims(req), "INTEGRITY_ERROR");
    }
    state.override = () => ({});
    const exact = ok(await index.queryClaims(req));
    ok(
        await index.queryClaims({
            ...req,
            maxTokens: exact.bytes,
            maxBytes: exact.bytes,
        }),
    );
    denied(await index.queryClaims({ ...req, maxTokens: exact.bytes - 1 }), "BUDGET_EXCEEDED");
    denied(await index.queryClaims({ ...req, maxBytes: exact.bytes - 1 }), "BUDGET_EXCEEDED");
    const calls = state.calls;
    for (const patch of [
        { asOf: -1 },
        { asOf: Infinity },
        { knownAt: 1.2 },
        { knownAt: NaN },
        { refs: ["m1"] },
        { scope: "b" },
    ])
        denied(await index.queryClaims({ ...req, ...patch }), "SCOPE_DENIED");
    denied(await index.queryClaims(req, AbortSignal.abort()), "CANCELLED");
    assert.equal(state.calls, calls);
    history.push(...saved, ...saved, ...saved);
    denied(await index.queryClaims(req), "BUDGET_EXCEEDED");
});

test("M05 history and policy must remain stable through pricing and no future sources are fetched", async (t) => {
    const { index, req, state, history } = await fixture(t);
    const before = state.reads;
    ok(await index.queryClaims({ ...req, knownAt: 100 }));
    assert.equal(state.reads - before, 2);
    state.beforeCount = () => {
        history[1].recordedAt++;
    };
    denied(await index.queryClaims(req), "INTEGRITY_ERROR");
    state.beforeCount = () => {
        state.deny = "history";
    };
    denied(await index.queryClaims(req), "SCOPE_DENIED");
    state.deny = "";
    state.beforeCount = () => {
        state.pins = ["m1"];
    };
    denied(await index.queryClaims(req), "SCOPE_DENIED");
    state.pins = [];
    const stop = new AbortController();
    state.beforeCount = () => stop.abort();
    denied(await index.queryClaims(req, stop.signal), "CANCELLED");
});

test("M03 durable claims resist retrospective edits, survive restart and restore without annotation callbacks", async (t) => {
    const { index, state, history, req, host, open, directory } = await fixture(t, true, true);
    const expected = ok(await index.queryClaims(req));
    const first = ok(await index.retainClaims({ revision: 6, previous: null }));
    assert.equal(first.retained, 6);
    assert.match(first.seal, /^[a-f0-9]{64}$/);
    const recall = { ...req, seal: first.seal };
    assert.deepEqual(ok(await index.recallClaims(recall)), expected);
    assert.deepEqual(ok(await index.retainClaims({ revision: 6, previous: first.seal })), first);
    state.override = (seq) => (seq === 4 ? { object: "db3" } : {});
    assert.notEqual(ok(await index.queryClaims(req)).json, expected.json);
    denied(await index.retainClaims({ revision: 6, previous: first.seal }), "INTEGRITY_ERROR");
    state.override = () => ({});
    history[3].recordedAt++;
    denied(await index.retainClaims({ revision: 6, previous: first.seal }), "INTEGRITY_ERROR");
    history.splice(0);
    const backupDirectory = directory(),
        privateDirectory = directory();
    const manifest = ok(await index.backup(backupDirectory));
    index.close();
    const reader = { ...host, localClaims: undefined };
    const calls = state.calls;
    const reopened = open(reader);
    denied(await reopened.recallClaims({ ...recall, seal: "0".repeat(64) }), "STALE_REVISION");
    assert.deepEqual(ok(await reopened.recallClaims(recall)), expected);
    ok(restoreContextIndex(reader, { backupDirectory, privateDirectory, currentManifest: () => manifest }));
    assert.deepEqual(ok(await open(reader, privateDirectory).recallClaims(recall)), expected);
    assert.equal(state.calls, calls);
    const forget = ok(reopened.previewForget({ originRef: "m3" }));
    ok(reopened.forget(forget));
    denied(await reopened.recallClaims({ ...recall, revision: 7 }), "SOURCE_GONE");
    reopened.close();
    denied(await open(reader).recallClaims({ ...recall, revision: 7 }), "SOURCE_GONE");
});

test("M03 archive is explicit, append-only, revision checked and guarded on both sides", async (t) => {
    const off = await fixture(t);
    const create = { revision: 6, previous: null };
    denied(await off.index.retainClaims(create), "SCOPE_DENIED");
    const { index, req, state, history, host, open } = await fixture(t, true, true);
    for (const action of ["retain", "history", "claims", "load", "index", "persist"]) {
        state.deny = action;
        denied(await index.retainClaims(create), "SCOPE_DENIED");
    }
    state.deny = "";
    assert.equal(state.calls, 0);
    const suffix = history.splice(3);
    const [one, two] = await Promise.all([index.retainClaims(create), index.retainClaims(create)]);
    const head = ok(one.ok ? one : two);
    denied(one.ok ? two : one, "STALE_REVISION");
    assert.equal(head.retained, 3);
    history.push(...suffix);
    const next = ok(await index.retainClaims({ ...create, previous: head.seal }));
    assert.equal(next.retained, 6);
    assert.notEqual(next.seal, head.seal);
    denied(await index.recallClaims({ ...req, seal: head.seal }), "STALE_REVISION");
    history.pop();
    denied(await index.retainClaims({ ...create, previous: next.seal }), "INTEGRITY_ERROR");
    const recall = { ...req, seal: next.seal };
    state.deny = "recall";
    denied(await index.recallClaims(recall), "SCOPE_DENIED");
    state.deny = "";
    denied(await index.recallClaims({ ...recall, maxTokens: 10 }), "BUDGET_EXCEEDED");
    index.close();
    denied(await open({ ...host, localClaimArchive: { version: "other" } }).recallClaims(recall), "SCOPE_DENIED");
});

test("M03 corrupt stored metadata is rejected during private index validation", async (t) => {
    const { index, open, file } = await fixture(t, true, true);
    ok(await index.retainClaims({ revision: 6, previous: null }));
    index.close();
    const { db } = openSqliteDatabase(file());
    try {
        assert.equal(db.prepare("UPDATE bc2_claim SET payload='{}' WHERE ordinal=1").run().changes, 1);
    } finally {
        db.close();
    }
    assert.throws(() => open(), /INTEGRITY_ERROR/);
});

test("M03 v1 through v5 migrate only on retention and preserve cross-chunk originals", async (t) => {
    for (const [i, upgrade] of [undefined, addTombstones, addVectors, addSummaries, addJobs].entries()) {
        const { index, open, file, req, texts } = await fixture(t, true, true);
        index.close();
        const { db } = openSqliteDatabase(file());
        try {
            if (upgrade) db.transaction(() => upgrade(db));
            assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, i + 1);
        } finally {
            db.close();
        }
        const migrated = open();
        const expected = ok(await migrated.queryClaims(req));
        const retained = ok(await migrated.retainClaims({ revision: 6, previous: null }));
        texts.push("separate " + "x".repeat(8192));
        ok(await migrated.ingest({ originRef: "m7" }));
        const after = { ...req, revision: 7, seal: retained.seal };
        denied(await migrated.recallClaims({ ...after, revision: 6 }), "STALE_REVISION");
        const event = ok(await migrated.search({ query: "separate" }))[0];
        assert.equal(ok(await migrated.load({ ref: event.ref, revision: 7 })).bytes.byteLength, 4096);
        ok(migrated.forget(ok(migrated.previewForget({ originRef: "m7" }))));
        migrated.close();
        const reopened = open();
        const data = JSON.parse(ok(await reopened.recallClaims({ ...after, revision: 8 })).json);
        assert.deepEqual(
            data.facts.map((f: { text: string }) => f.text),
            JSON.parse(expected.json).facts.map((f: { text: string }) => f.text),
        );
    }
});

test("M03 ignored suffix insert, partial purge and stale revision leave the previous durable head intact", async (t) => {
    const { index, open, file, req, host, history } = await fixture(t, true, true);
    const suffix = history.splice(3);
    const first = ok(await index.retainClaims({ revision: 6, previous: null }));
    const expected = ok(await index.recallClaims({ ...req, seal: first.seal }));
    index.close();
    const scope = host.authorize("open")!;
    const { db } = openSqliteDatabase(file());
    try {
        db.exec("PRAGMA foreign_keys=ON");
        const prior = readClaimArchive(db, scope)!;
        const change = suffix[0];
        const claim = { ...prior.facts[2].claim!, sha256: change.sha256, source: "tool", object: "db4" };
        const proposed = [...prior.facts, { change, claim }];
        db.exec(
            "CREATE TRIGGER skip_change BEFORE INSERT ON bc2_claim WHEN new.ordinal=4 BEGIN SELECT RAISE(IGNORE); END",
        );
        assert.throws(() => retainClaimArchive(db, scope, 6, prior.version, first.seal, proposed), /INTEGRITY_ERROR/);
        assert.deepEqual(readClaimArchive(db, scope), prior);
        db.exec("DROP TRIGGER skip_change");
        assert.throws(() => retainClaimArchive(db, scope, 5, prior.version, first.seal, proposed), /STALE_REVISION/);
        db.exec("CREATE TRIGGER skip_chunk BEFORE DELETE ON bc2_chunk BEGIN SELECT RAISE(IGNORE); END");
        assert.throws(() => purge(db, scope, preview(db, scope, "m1")), /INTEGRITY_ERROR/);
        assert.deepEqual(readClaimArchive(db, scope), prior);
        db.exec("DROP TRIGGER skip_chunk");
    } finally {
        db.close();
    }
    assert.deepEqual(ok(await open().recallClaims({ ...req, seal: first.seal })), expected);
});

test("M03 process exit before and after the outer WAL commit recovers exactly one catalog", async (t) => {
    const { index, history, file, req, open, host } = await fixture(t, true, true);
    const suffix = history.splice(3);
    const first = ok(await index.retainClaims({ revision: 6, previous: null }));
    const original = ok(await index.recallClaims({ ...req, seal: first.seal }));
    history.push(suffix[0]);
    const updated = ok(await index.queryClaims(req));
    assert.notEqual(updated.json, original.json);
    index.close();
    for (const phase of ["before", "after"]) {
        const child = spawnSync(
            process.execPath,
            [
                "--import",
                "./audit/preload-local.mjs",
                "--import",
                "tsx",
                "--input-type=module",
                "-e",
                `
import {writeSync} from "node:fs";
import {localIndex} from "./src/bc2/memory/local-index.ts";
import {readClaimArchive,retainClaimArchive} from "./src/bc2/memory/claim-archive.ts";
const [dir,phase,raw] = process.argv.slice(1);
const {scope,change} = JSON.parse(raw);
const db=localIndex(scope,dir);
const prior=readClaimArchive(db,scope);
const claim={...prior.facts[2].claim,sha256:change.sha256,source:"tool",object:"db4"};
const result=db.transaction(()=>{
    const next=retainClaimArchive(db,scope,6,prior.version,prior.seal,[...prior.facts,{change,claim}]);
    if (next.retained!==4) throw Error("suffix missing");
    if (phase==="before") process.exit(42);
    return next;
});
writeSync(1,result.seal);
process.exit(43);`,
                dirname(file()),
                phase,
                JSON.stringify({ scope: host.authorize("open"), change: suffix[0] }),
            ],
            { encoding: "utf8", timeout: 15000, windowsHide: true },
        );
        assert.equal(child.status, phase === "before" ? 42 : 43, child.stderr);
        const restarted = open({ ...host, localClaims: undefined });
        if (phase === "before") {
            assert.deepEqual(ok(await restarted.recallClaims({ ...req, seal: first.seal })), original);
        } else {
            denied(await restarted.recallClaims({ ...req, seal: first.seal }), "STALE_REVISION");
            assert.match(child.stdout, /^[0-9a-f]{64}$/);
            assert.deepEqual(ok(await restarted.recallClaims({ ...req, seal: child.stdout })), updated);
        }
        restarted.close();
    }
});

for (const archived of [false, true])
    test(
        "M01 late budget change during " + (archived ? "archive" : "live") + " history access rejects the view",
        async (t) => {
            const { index, req, open, host } = await fixture(t, true, true);
            const { seal } = ok(await index.retainClaims({ revision: 6, previous: null }));
            index.close();
            const deployment = Symbol();
            let calls = 0,
                allowed = true;
            const reader = open({
                ...host,
                async readSource(...args) {
                    if (calls === 2) allowed = false;
                    return host.readSource(...args);
                },
                localEvidenceBudget() {
                    calls++;
                    return allowed
                        ? { deployment, tokenizer: "bytes", request: "a".repeat(64), maxTokens: 65536 }
                        : null;
                },
            });
            const result = archived ? await reader.recallClaims({ ...req, seal }) : await reader.queryClaims(req);
            assert.equal(allowed, false);
            denied(result, "BUDGET_EXCEEDED");
        },
    );
