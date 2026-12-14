import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
    mkdtempSync,
    realpathSync,
    rmSync,
    readdirSync,
    readFileSync,
    copyFileSync,
    symlinkSync,
    mkdirSync,
    linkSync,
    writeFileSync,
} from "node:fs";
import { dirname, basename, join } from "node:path";
import { tmpdir } from "node:os";
import { openSqliteDatabase } from "../src/storage/driver.js";
import { openContextIndex, restoreContextIndex } from "../src/bc2/retrieval/hybrid-search.js";

function privateStore(t: TestContext) {
    const parent = realpathSync.native(tmpdir());
    const dir = mkdtempSync(join(parent, "bc2-private-"));
    t.after(() => {
        const absolute = realpathSync(dir);
        assert.equal(absolute, dir);
        assert.equal(dirname(absolute), parent);
        assert.ok(basename(absolute).startsWith("bc2-private-"));
        rmSync(absolute, { recursive: true });
    });
    return {
        dir,
        opts: { privateDirectory: dir },
        files: () =>
            readdirSync(dir)
                .filter((p) => p.endsWith(".sqlite"))
                .map((p) => join(dir, p)),
    };
}
function host(project = "p1") {
    const grant = { principalId: "alice", scopeId: project, sessionId: "s1", version: 1 };
    return {
        deny: "",
        text: "first 🦀 SQLite WAL",
        authorize(action: string) {
            return action === this.deny ? null : grant;
        },
        async readSource(s: typeof grant, originRef: string) {
            return {
                ...s,
                originRef,
                seq: Number(originRef.slice(1)),
                bytes: Buffer.from(this.text),
                occurredAt: 123,
                visibility: "indexable" as const,
            };
        },
    };
}
const event = { originRef: "m1" };
const q = { query: "SQLite WAL" };
function ok<T>(outcome: { ok: true; value: T } | { ok: false; code: string }): T {
    if (!outcome.ok) assert.fail(outcome.code);
    return outcome.value;
}
test("private index persists only on request, pins one WAL writer and rechecks authorization", async (t) => {
    const { opts, files, dir } = privateStore(t);
    const h = host();
    h.deny = "persist";
    assert.throws(() => openContextIndex(h, opts), /^Error: SCOPE_DENIED$/);
    assert.deepEqual(readdirSync(dir), []);
    h.deny = "";
    const first = openContextIndex(h, opts);
    let stored, receipt;
    try {
        stored = ok(await first.ingest(event));
        [receipt] = ok(await first.search(q));
        assert.equal(files().length, 1);
        assert.ok(readdirSync(dir).some((f) => f.endsWith("-wal")));
        assert.throws(() => openContextIndex(h, opts), /^Error: INDEX_DEGRADED$/);
        h.deny = "persist";
        assert.deepEqual(await first.search(q), { ok: false, code: "SCOPE_DENIED", retryable: false });
    } finally {
        first.close();
    }
    const file = files()[0];
    const { db } = openSqliteDatabase(file, undefined, { readOnly: true });
    try {
        assert.equal((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode, "wal");
        assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
        assert.equal((db.prepare("SELECT count(*) AS n FROM bc2_audit").get() as { n: number }).n, 1);
    } finally {
        db.close();
    }
    h.deny = "";
    const second = openContextIndex(h, opts);
    try {
        assert.deepEqual(ok(await second.ingest(event)), stored);
        assert.deepEqual(ok(await second.search(q)), [receipt]);
        assert.equal(Buffer.from(ok(await second.load({ ref: receipt.ref })).bytes).toString(), h.text);
        h.text = "changed";
        assert.deepEqual(await second.load({ ref: receipt.ref }), {
            ok: false,
            code: "INTEGRITY_ERROR",
            retryable: false,
        });
    } finally {
        second.close();
    }
});
test("private index rejects directory aliases, hardlinks, stale sidecars and unexpected settings", async (t) => {
    const { opts, dir, files } = privateStore(t);
    const h = host();
    assert.throws(() => openContextIndex(h, { privateDirectory: "." }), /^Error: SCOPE_DENIED$/);
    const child = join(dir, "sub");
    mkdirSync(child, { mode: 0o700 });
    const alias = join(dir, "alias");
    symlinkSync(child, alias, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => openContextIndex(h, { privateDirectory: alias }), /^Error: SCOPE_DENIED$/);
    const idx = openContextIndex(h, opts);
    idx.close();
    const path = files()[0];
    linkSync(path, join(dir, "hard"));
    assert.throws(() => openContextIndex(h, opts), /^Error: SCOPE_DENIED$/);
    const other = host("p2");
    const otherIndex = openContextIndex(other, opts);
    otherIndex.close();
    const second = files().find((p) => p !== path)!;
    const orphan = join(dir, "orphan");
    writeFileSync(orphan, "unrelated", { mode: 0o600 });
    linkSync(orphan, second + "-wal");
    assert.throws(() => openContextIndex(other, opts), /^Error: SCOPE_DENIED$/);
    assert.equal(readFileSync(orphan, "utf8"), "unrelated");
});
test("separate projects reject substituted databases even with identical events", async (t) => {
    const { opts, files } = privateStore(t);
    const first = openContextIndex(host(), opts);
    try {
        ok(await first.ingest(event));
    } finally {
        first.close();
    }
    const [path] = files();
    const second = openContextIndex(host("p2"), opts);
    try {
        ok(await second.ingest(event));
    } finally {
        second.close();
    }
    const other = files().find((p) => p !== path)!;
    copyFileSync(path, other);
    assert.throws(() => openContextIndex(host("p2"), opts), /^Error: INTEGRITY_ERROR$/);
});
for (const [title, sql] of [
    ["audit chain", "UPDATE bc2_audit SET entry_hash=printf('%064d',0) WHERE seq=1"],
    ["FTS5 source", "UPDATE bc2_fts SET search_text='altered' WHERE rowid=1"],
    ["missing chunk", "DELETE FROM bc2_chunk WHERE rowid=1"],
    ["revision counter", "UPDATE bc2_session SET rev=0"],
    ["unexpected trigger", "CREATE TRIGGER foreign_trigger AFTER INSERT ON bc2_chunk BEGIN SELECT 1; END"],
    ["future schema", "PRAGMA user_version=9"],
]) {
    test("fail closed before reuse after tampering with " + title, async (t) => {
        const { opts, files } = privateStore(t);
        const h = host();
        const index = openContextIndex(h, opts);
        try {
            ok(await index.ingest(event));
            h.text = "b".repeat(4095) + "🦀 漢字";
            ok(await index.ingest({ originRef: "m2" }));
        } finally {
            index.close();
        }
        const file = files()[0];
        assert.ok(file);
        const { db } = openSqliteDatabase(file);
        try {
            db.exec(sql);
        } finally {
            db.close();
        }
        assert.throws(() => openContextIndex(h, opts), /^Error: INTEGRITY_ERROR$/);
    });
}
test("secret indicators block a disk write including all WAL sidecars", async (t) => {
    const { opts, dir } = privateStore(t);
    const h = host();
    h.text = "password=NEVER_INDEX_THIS_421";
    const index = openContextIndex(h, opts);
    try {
        assert.deepEqual(await index.ingest(event), { ok: false, code: "SCOPE_DENIED", retryable: false });
        assert.equal(ok(index.status()).revision, 0);
    } finally {
        index.close();
    }
    assert.ok(readdirSync(dir).length > 0);
    for (const path of readdirSync(dir))
        assert.equal(readFileSync(join(dir, path)).includes("NEVER_INDEX_THIS_421"), false);
});
test("new process can reopen a WAL committed without calling close on the original handle", async (t) => {
    const { dir, opts } = privateStore(t);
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
 import {openContextIndex} from "./src/bc2/retrieval/hybrid-search.ts";
 const grant={principalId:"alice",scopeId:"p1",sessionId:"s1",version:1};
 const db=openContextIndex({authorize:()=>grant,async readSource(s,originRef){
 return {...s,originRef,seq:1,bytes:Buffer.from("first 🦀 SQLite WAL"),occurredAt:123,visibility:"indexable"}
 }},{privateDirectory:process.argv[1]});
 const result=await db.ingest({originRef:"m1"});
 process.exit(result.ok?0:1);
 `,
            dir,
        ],
        { timeout: 10000, encoding: "utf8" },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.ok(readdirSync(dir).some((f) => f.endsWith("-wal")));
    const recovered = openContextIndex(host(), opts);
    try {
        assert.equal(ok(recovered.status()).revision, 1);
        assert.equal(ok(await recovered.search(q)).length, 1);
    } finally {
        recovered.close();
    }
});
test("valid multiple events, UTF-8 boundaries and empty replay survive close with exactly one audit entry per event", async (t) => {
    const { opts, files } = privateStore(t);
    const h = host();
    openContextIndex(h, opts).close();
    const index = openContextIndex(h, opts);
    try {
        for (let i = 1; i <= 16; i++) {
            h.text = "x".repeat(4095) + "🦀 漢字 " + i;
            ok(await index.ingest({ originRef: "m" + i }));
        }
    } finally {
        index.close();
    }
    const restored = openContextIndex(h, opts);
    try {
        assert.equal(ok(restored.status()).revision, 16);
        const [hit] = ok(await restored.search({ query: "漢字 16" }));
        assert.equal(hit.startByte, 4095);
        assert.equal(Buffer.from(ok(await restored.load({ ref: hit.ref })).bytes).toString(), "🦀 漢字 16");
    } finally {
        restored.close();
    }
    assert.equal(files().length, 1);
});

test("ill-formed stored UTF-8 cannot impersonate a legitimate replacement character after restart", async (t) => {
    const { opts, files } = privateStore(t);
    const h = host();
    h.text = "�";
    const index = openContextIndex(h, opts);
    try {
        ok(await index.ingest(event));
    } finally {
        index.close();
    }
    const { db } = openSqliteDatabase(files()[0]);
    try {
        db.exec("UPDATE bc2_fts SET search_text=CAST(X'FF' AS TEXT) WHERE rowid=1");
    } finally {
        db.close();
    }
    assert.throws(() => openContextIndex(h, opts).close(), /^Error: INTEGRITY_ERROR$/);
});
test("live WAL backup manifest, restore into a fresh private directory and replay at the same revision", async (t) => {
    const store = privateStore(t),
        archive = privateStore(t),
        destination = privateStore(t);
    const h = host();
    const index = openContextIndex(h, store.opts);
    try {
        ok(await index.ingest(event));
        const [receipt] = ok(await index.search(q));
        const manifest = ok(await index.backup(archive.dir));
        assert.equal(manifest.revision, 1);
        assert.match(manifest.sha256, /^[a-f0-9]{64}$/);
        assert.equal(archive.files().length, 0);
        const [name] = readdirSync(archive.dir);
        assert.equal(
            createHash("sha256")
                .update(readFileSync(join(archive.dir, name)))
                .digest("hex"),
            manifest.sha256,
        );
        assert.equal((await index.backup(archive.dir)).ok, false);
        const options = { ...destination.opts, backupDirectory: archive.dir, currentManifest: () => manifest };
        h.deny = "restore";
        assert.deepEqual(restoreContextIndex(h, options), { ok: false, code: "SCOPE_DENIED", retryable: false });
        h.deny = "";
        assert.equal(restoreContextIndex(host("p2"), options).ok, false);
        assert.equal(restoreContextIndex(h, { ...options, currentManifest: () => null }).ok, false);
        assert.equal(
            restoreContextIndex(h, { ...options, currentManifest: () => ({ ...manifest, revision: 2 }) }).ok,
            false,
        );
        assert.equal(destination.files().length, 0);
        assert.deepEqual(ok(restoreContextIndex(h, options)), { revision: 1 });
        assert.equal(restoreContextIndex(h, options).ok, false);
        const restored = openContextIndex(h, destination.opts);
        try {
            assert.deepEqual(ok(await restored.search(q)), [receipt]);
            assert.deepEqual(Buffer.from(ok(await restored.load({ ref: receipt.ref })).bytes), Buffer.from(h.text));
        } finally {
            restored.close();
        }
    } finally {
        index.close();
    }
});
test("backup refuses concurrent changes, mid-copy revocation, altered snapshot or invalidated checkpoint", async (t) => {
    const store = privateStore(t),
        archive = privateStore(t),
        destination = privateStore(t);
    const h = host();
    const index = openContextIndex(h, store.opts);
    try {
        ok(await index.ingest(event));
        const writing = index.backup(archive.dir);
        h.deny = "export";
        assert.deepEqual(await writing, { ok: false, code: "SCOPE_DENIED", retryable: false });
        assert.deepEqual(readdirSync(archive.dir), []);
        h.deny = "";
        const pending = index.backup(archive.dir);
        assert.equal((await index.ingest({ originRef: "m2" })).ok, false);
        const manifest = ok(await pending);
        const options = { ...destination.opts, backupDirectory: archive.dir };
        let count = 0;
        assert.equal(
            restoreContextIndex(h, { ...options, currentManifest: () => (++count === 1 ? manifest : null) }).ok,
            false,
        );
        assert.deepEqual(readdirSync(destination.dir), []);
        const [name] = readdirSync(archive.dir);
        writeFileSync(join(archive.dir, name), "damaged");
        assert.deepEqual(restoreContextIndex(h, { ...options, currentManifest: () => manifest }), {
            ok: false,
            code: "INTEGRITY_ERROR",
            retryable: false,
        });
        assert.deepEqual(readdirSync(destination.dir), []);
    } finally {
        index.close();
    }
});
test("close during backup never publishes the pending copy, RAM cannot export", async (t) => {
    const store = privateStore(t),
        archive = privateStore(t);
    const h = host();
    const ram = openContextIndex(h);
    try {
        assert.deepEqual(await ram.backup(archive.dir), { ok: false, code: "SCOPE_DENIED", retryable: false });
    } finally {
        ram.close();
    }
    const index = openContextIndex(h, store.opts);
    ok(await index.ingest(event));
    const pending = index.backup(archive.dir);
    index.close();
    assert.equal((await pending).ok, false);
    assert.deepEqual(readdirSync(archive.dir), []);
});

test("relabeling an otherwise valid archive cannot authorize another scope, cancellation publishes no snapshot", async (t) => {
    const store = privateStore(t),
        archive = privateStore(t),
        target = privateStore(t),
        alternate = privateStore(t);
    const a = openContextIndex(host(), store.opts);
    const b = openContextIndex(host("p2"), store.opts);
    try {
        ok(await a.ingest(event));
        ok(await b.ingest(event));
        const control = new AbortController();
        const task = a.backup(archive.dir, control.signal);
        control.abort();
        assert.deepEqual(await task, { ok: false, code: "CANCELLED", retryable: false });
        assert.deepEqual(readdirSync(archive.dir), []);
        const manifest = ok(await a.backup(archive.dir));
        ok(await b.backup(alternate.dir));
        const path = join(archive.dir, readdirSync(archive.dir)[0]);
        copyFileSync(path, join(archive.dir, readdirSync(alternate.dir)[0]));
        assert.deepEqual(
            restoreContextIndex(host("p2"), {
                ...target.opts,
                backupDirectory: archive.dir,
                currentManifest: () => manifest,
            }),
            { ok: false, code: "INTEGRITY_ERROR", retryable: false },
        );
        assert.deepEqual(readdirSync(target.dir), []);
    } finally {
        a.close();
        b.close();
    }
});
test("host-only forget requires an exact single-use preview, rejects active backups and invalidates earlier manifests", async (t) => {
    const store = privateStore(t),
        archive = privateStore(t),
        restored = privateStore(t);
    let accepted = false;
    const h = host();
    let current = true;
    const index = openContextIndex(
        {
            ...h,
            authorize: h.authorize.bind(h),
            readSource: h.readSource.bind(h),
            confirmForget(s: { scopeId: string }, p: { originRef: string; revision: number; chunks: number }) {
                assert.equal(s.scopeId, "p1");
                assert.equal(p.originRef, "m1");
                if (accepted) current = false;
                return accepted;
            },
        },
        store.opts,
    );
    try {
        h.text = "SQLite WAL " + "x".repeat(4096);
        ok(await index.ingest(event));
        const [receipt] = ok(await index.search(q));
        const preview = ok(index.previewForget(event));
        assert.equal(preview.chunks, 2);
        assert.equal(JSON.stringify(preview).includes("SQLite"), false);
        assert.equal(index.forget({ ...preview }).ok, false);
        assert.equal(index.forget(preview).ok, false);
        assert.equal(ok(index.status()).revision, 1);
        const stale = ok(index.previewForget(event));
        h.text = "other event";
        ok(await index.ingest({ originRef: "m2" }));
        accepted = true;
        assert.deepEqual(index.forget(stale), { ok: false, code: "STALE_REVISION", retryable: true });
        const manifest = ok(await index.backup(archive.dir));
        const confirm = ok(index.previewForget(event));
        assert.equal(ok(index.forget(confirm)).revision, 3);
        assert.equal(index.forget(confirm).ok, false);
        assert.equal(current, false);
        assert.equal(
            restoreContextIndex(h, {
                ...restored.opts,
                backupDirectory: archive.dir,
                currentManifest: () => (current ? manifest : null),
            }).ok,
            false,
        );
        assert.deepEqual(await index.search(q), { ok: false, code: "NO_MATCH", retryable: false });
        assert.deepEqual(await index.load({ ref: receipt.ref }), { ok: false, code: "SOURCE_GONE", retryable: false });
        h.text = "SQLite WAL " + "x".repeat(4096);
        assert.deepEqual(await index.ingest(event), { ok: false, code: "SOURCE_GONE", retryable: false });
    } finally {
        index.close();
    }
    const reopened = openContextIndex(h, store.opts);
    try {
        assert.equal(ok(reopened.status()).revision, 3);
        assert.equal((await reopened.ingest(event)).ok, false);
        assert.deepEqual(await reopened.search(q), { ok: false, code: "NO_MATCH", retryable: false });
        h.text = "other event";
        assert.equal(ok(await reopened.search({ query: "other" })).length, 1);
        h.text = "new event";
        assert.equal(ok(await reopened.ingest({ originRef: "m3" })).revision, 4);
    } finally {
        reopened.close();
    }
    const again = openContextIndex(h, store.opts);
    try {
        assert.equal(ok(again.status()).revision, 4);
    } finally {
        again.close();
    }
});
test("no deletion without host confirmation and fresh grant, and no reuse of a preview after revocation", async (t) => {
    const h = host();
    const index = openContextIndex(h);
    t.after(() => index.close());
    ok(await index.ingest(event));
    const preview = ok(index.previewForget(event));
    assert.equal(index.forget(preview).ok, false);
    const y = openContextIndex({ ...h, authorize: h.authorize.bind(h), confirmForget: () => true });
    t.after(() => y.close());
    ok(await y.ingest(event));
    assert.equal(y.forget(preview).ok, false);
    const token = ok(y.previewForget(event));
    h.deny = "delete";
    assert.equal(y.forget(token).ok, false);
    h.deny = "";
    assert.equal(y.forget(token).ok, false);
    assert.equal(ok(await y.search(q)).length, 1);
});
test("in-flight retrieval cannot consult a later deleted source after waiting for the first candidate", async (t) => {
    const h = host();
    let waiting = false,
        release!: () => void;
    const pause = new Promise<void>((resolve) => {
        release = resolve;
    });
    const seen: string[] = [];
    const index = openContextIndex({
        ...h,
        confirmForget: () => true,
        async readSource(s: Parameters<typeof h.readSource>[0], ref: string) {
            seen.push(ref);
            if (waiting) await pause;
            return { ...(await h.readSource(s, ref)), bytes: Buffer.from("SQLite WAL " + ref) };
        },
    });
    t.after(() => index.close());
    for (const originRef of ["m1", "m2"]) ok(await index.ingest({ originRef }));
    seen.length = 0;
    waiting = true;
    const pending = index.search(q);
    assert.equal(seen.length, 1);
    const victim = seen[0] === "m1" ? "m2" : "m1";
    ok(index.forget(ok(index.previewForget({ originRef: victim }))));
    release();
    assert.deepEqual(await pending, { ok: false, code: "STALE_REVISION", retryable: true });
    assert.equal(seen.length, 1);
});
test("backup after deletion preserves both tombstones, corrupt removal fails closed", async (t) => {
    const store = privateStore(t),
        archive = privateStore(t),
        restored = privateStore(t);
    const h = { ...host(), confirmForget: () => true };
    const index = openContextIndex(h, store.opts);
    try {
        ok(await index.ingest(event));
        ok(await index.ingest({ originRef: "m2" }));
        const preview = ok(index.previewForget(event));
        const copying = index.backup(archive.dir);
        assert.equal(index.forget(preview).ok, false);
        ok(await copying);
        ok(index.forget(ok(index.previewForget(event))));
        ok(index.forget(ok(index.previewForget({ originRef: "m2" }))));
        const latest = privateStore(t);
        const manifest = ok(await index.backup(latest.dir));
        ok(restoreContextIndex(h, { ...restored.opts, backupDirectory: latest.dir, currentManifest: () => manifest }));
    } finally {
        index.close();
    }
    const after = openContextIndex(h, restored.opts);
    try {
        assert.equal(ok(after.status()).revision, 4);
        assert.deepEqual(await after.search(q), { ok: false, code: "NO_MATCH", retryable: false });
        assert.deepEqual(await after.ingest(event), { ok: false, code: "SOURCE_GONE", retryable: false });
    } finally {
        after.close();
    }
    const { db } = openSqliteDatabase(restored.files()[0]);
    try {
        for (const table of ["bc2_fts", "bc2_chunk"])
            assert.equal(db.prepare("SELECT 1 FROM " + table).get(), undefined);
        assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 2);
        db.exec("DELETE FROM bc2_tombstone WHERE seq=3");
    } finally {
        db.close();
    }
    assert.throws(() => openContextIndex(h, restored.opts).close(), /^Error: INTEGRITY_ERROR$/);
});
test("SQL abort during first purge rolls back FTS, migration and revision", async () => {
    const { initialize, append, preview, verified, purge, revision, candidates } =
        await import("../src/bc2/memory/episodic.js");
    const { db } = openSqliteDatabase(":memory:");
    const h = host(),
        s = h.authorize("open")!;
    try {
        initialize(db, s);
        append(db, s, verified(s, "m1", await h.readSource(s, "m1")), 0);
        db.exec("CREATE TRIGGER reject_purge BEFORE DELETE ON bc2_chunk BEGIN SELECT RAISE(ABORT,'rollback'); END");
        assert.throws(() => purge(db, s, preview(db, s, "m1")));
        assert.equal(revision(db, s), 1);
        assert.equal(candidates(db, s, { literal: '"SQLite WAL"' }).length, 1);
        assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 1);
        assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='bc2_tombstone'").get(), undefined);
    } finally {
        db.close();
    }
});
test("persistent vectors respect generations, project scope, source tombstones, restore and corruption checks", async (t) => {
    const store = privateStore(t),
        archive = privateStore(t),
        target = privateStore(t);
    let calls = 0;
    const provider = {
        modelId: "fixture",
        revision: "one",
        preprocess: "raw",
        dimension: 2,
        minCosine: 0.8,
        async embed(texts: readonly string[]) {
            calls++;
            return texts.map(() => new Float32Array([3, 4]));
        },
    };
    const h = { ...host(), localEmbedding: provider, confirmForget: () => true };
    const ask = { query: "semantic", mode: "adaptive" as const };
    const index = openContextIndex(h, store.opts);
    try {
        ok(await index.ingest(event));
        assert.equal(ok(await index.vectorize(event)).indexed, 1);
        assert.equal(ok(await index.vectorize(event)).indexed, 0);
    } finally {
        index.close();
    }
    for (const change of [{ revision: "two" }, { modelId: "another" }, { preprocess: "lower" }, { dimension: 3 }]) {
        const other = openContextIndex({ ...h, localEmbedding: { ...provider, ...change } }, store.opts);
        try {
            assert.equal((await other.search(ask)).ok, false);
        } finally {
            other.close();
        }
    }
    const project = openContextIndex({ ...host("other"), localEmbedding: provider }, store.opts);
    try {
        ok(await project.ingest(event));
        assert.equal((await project.search(ask)).ok, false);
    } finally {
        project.close();
    }
    assert.equal(calls, 2);
    const resumed = openContextIndex(h, store.opts);
    try {
        assert.equal(ok(await resumed.search(ask)).length, 1);
        const manifest = ok(await resumed.backup(archive.dir));
        ok(restoreContextIndex(h, { ...target.opts, backupDirectory: archive.dir, currentManifest: () => manifest }));
        ok(resumed.forget(ok(resumed.previewForget(event))));
        assert.equal((await resumed.search(ask)).ok, false);
        assert.equal((await resumed.vectorize(event)).ok, false);
    } finally {
        resumed.close();
    }
    const restored = openContextIndex(h, target.opts);
    try {
        assert.equal(ok(await restored.search(ask)).length, 1);
    } finally {
        restored.close();
    }
    const { db } = openSqliteDatabase(target.files()[0]);
    try {
        db.exec("UPDATE bc2_embedding SET vector=zeroblob(8)");
    } finally {
        db.close();
    }
    assert.throws(() => openContextIndex(h, target.opts).close(), /^Error: INTEGRITY_ERROR$/);
    for (const file of store.files()) {
        const { db } = openSqliteDatabase(file);
        try {
            if ((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version === 3)
                assert.equal(db.prepare("SELECT 1 FROM bc2_embedding").get(), undefined);
        } finally {
            db.close();
        }
    }
});

test("ANN configuration is host-only, rejects invalid modes and keeps small generations exact", async (t) => {
    const h = host();
    const provider = {
        modelId: "test",
        revision: "v1",
        preprocess: "raw",
        dimension: 64,
        minCosine: 0.75,
        async embed(texts: readonly string[]) {
            return texts.map(() => new Float32Array(64).fill(1));
        },
    };
    for (const search of ["", null, 0, "external"]) {
        const bad = Object.assign({}, provider, { search });
        assert.throws(
            () => openContextIndex({ ...h, localEmbedding: bad as unknown as typeof provider }).close(),
            /^Error: SCOPE_DENIED$/,
        );
    }
    const configured = { ...provider, search: "binary" as const };
    const index = openContextIndex({ ...h, localEmbedding: configured });
    t.after(() => index.close());
    ok(await index.ingest(event));
    ok(await index.vectorize(event));
    const ask = { query: "semantic", mode: "adaptive" as const };
    const input = { ...ask, search: "binary" };
    assert.equal((await index.search(input)).ok, false);
    const hit = await index.search(ask);
    assert.equal(ok(hit).length, 1);
    assert.equal("incomplete" in hit, false);
});
test("ANN rebuilds per authorized generation, refreshes on insert and purge and flags pruned results", async (t) => {
    const { opts } = privateStore(t);
    const h = host();
    const dim = 65;
    const vector = (seq: number) => {
        if (seq === 1101) return new Float32Array(dim).fill(1);
        const bits = createHash("sha256").update(String(seq)).digest();
        return Float32Array.from({ length: dim }, (_, i) => (bits[i >> 3] & (1 << (i % 8)) ? 1 : -1));
    };
    const provider = {
        modelId: "synthetic",
        revision: "v1",
        preprocess: "raw",
        dimension: dim,
        minCosine: 0.01,
        async embed(texts: readonly string[]) {
            return texts.map((text) => vector(text === "semantic" ? 1101 : Number(text.slice(6))));
        },
    };
    const base = {
        ...h,
        authorize: h.authorize.bind(h),
        confirmForget: () => true,
        async readSource(s: Parameters<typeof h.readSource>[0], ref: string) {
            const original = await h.readSource(s, ref);
            return { ...original, bytes: Buffer.from("entry " + original.seq) };
        },
    };
    const binary = { ...base, localEmbedding: { ...provider, search: "binary" as const } };
    const ask = { query: "semantic", mode: "adaptive" as const };
    let index = openContextIndex({ ...base, localEmbedding: provider }, opts);
    try {
        const add = async (n: number) => {
            const ev = { originRef: "m" + n };
            ok(await index.ingest(ev));
            ok(await index.vectorize(ev));
        };
        for (let i = 1; i <= 1100; i++) await add(i);
        const oracle = await index.search(ask);
        assert.equal("incomplete" in oracle, false);
        assert.equal(ok(oracle).length, 20);
        index.close();
        index = openContextIndex(binary, opts);
        const first = await index.search(ask);
        assert.deepEqual(ok(first), ok(oracle));
        assert.ok("incomplete" in first && first.incomplete === true);
        assert.deepEqual(await index.search(ask), first);
        assert.equal("incomplete" in (await index.search({ query: "entry" })), false);
        h.deny = "embed";
        assert.deepEqual(await index.search(ask), { ok: false, code: "SCOPE_DENIED", retryable: false });
        h.deny = "";
        await add(1101);
        index.close();
        index = openContextIndex({ ...binary, localEmbedding: { ...binary.localEmbedding, minCosine: 0.99 } }, opts);
        const sparse = await index.search(ask);
        assert.equal("incomplete" in sparse, false);
        assert.equal(ok(sparse).length, 1);
        const top = ok(sparse)[0];
        assert.equal(Buffer.from(ok(await index.load({ ref: top.ref })).bytes).toString(), "entry 1101");
        ok(index.forget(ok(index.previewForget({ originRef: "m1101" }))));
        assert.deepEqual(await index.search(ask), { ok: false, code: "NO_MATCH", retryable: false });
        index.close();
        index = openContextIndex(binary, opts);
        const after = await index.search(ask);
        assert.deepEqual(
            ok(after).map((x) => x.ref),
            ok(first).map((x) => x.ref),
        );
        index.close();
        index = openContextIndex(binary, opts);
        assert.deepEqual(await index.search(ask), after);
        index.close();
        index = openContextIndex({ ...binary, localEmbedding: { ...binary.localEmbedding, revision: "v2" } }, opts);
        assert.deepEqual(await index.search(ask), { ok: false, code: "NO_MATCH", retryable: false });
    } finally {
        index.close();
    }
});

test("generation backfill resumes the uncommitted event after process exit without replaying committed calls", async (t) => {
    const { dir, opts } = privateStore(t);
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
 import {openContextIndex} from "./src/bc2/retrieval/hybrid-search.ts";
 const grant={principalId:"alice",scopeId:"p1",sessionId:"s1",version:1};
 const db=openContextIndex({authorize:()=>grant,async readSource(s,originRef){
 const seq=Number(originRef.slice(1));
 return {...s,originRef,seq,bytes:Buffer.from("entry "+seq),occurredAt:123,visibility:"indexable"}
 },localEmbedding:{modelId:"fault",revision:"one",preprocess:"raw",dimension:2,minCosine:0.9,async embed(texts){
 if(texts[0]==="entry 2") process.exit(44);
 return texts.map(()=>new Float32Array([1,0]));
 }}},{privateDirectory:process.argv[1]});
 for(let i=1;i<=3;i++) if(!(await db.ingest({originRef:"m"+i})).ok) process.exit(1);
 if(!(await db.vectorizeNext()).ok) process.exit(2);
 await db.vectorizeNext();
 process.exit(3);
 `,
            dir,
        ],
        { timeout: 10000, encoding: "utf8" },
    );
    assert.equal(child.status, 44, child.stderr);
    assert.ok(readdirSync(dir).some((f) => f.endsWith("-wal")));
    const base = host();
    const encoded: string[] = [];
    const h = {
        ...base,
        confirmForget: () => true,
        async readSource(s: Parameters<typeof base.readSource>[0], ref: string) {
            const row = await base.readSource(s, ref);
            return { ...row, bytes: Buffer.from("entry " + row.seq) };
        },
        localEmbedding: {
            modelId: "fault",
            revision: "one",
            preprocess: "raw",
            dimension: 2,
            minCosine: 0.9,
            async embed(texts: readonly string[]) {
                encoded.push(...texts);
                return texts.map(() => new Float32Array([1, 0]));
            },
        },
    };
    let idx = openContextIndex(h, opts);
    try {
        assert.deepEqual(ok(idx.embeddingStatus()), { revision: 3, chunks: 3, indexed: 1, ready: false });
        ok(idx.forget(ok(idx.previewForget({ originRef: "m3" }))));
        assert.deepEqual(ok(await idx.vectorizeNext()), { indexed: 1, exhausted: false });
        assert.equal(ok(await idx.vectorizeNext()).exhausted, true);
        assert.deepEqual(encoded, ["entry 2"]);
        idx.close();
        idx = openContextIndex(h, opts);
        assert.deepEqual(ok(idx.embeddingStatus()), { revision: 4, chunks: 2, indexed: 2, ready: true });
        idx.close();
        idx = openContextIndex({ ...h, localEmbedding: { ...h.localEmbedding, revision: "two" } }, opts);
        assert.deepEqual(ok(idx.embeddingStatus()), { revision: 4, chunks: 2, indexed: 0, ready: false });
        for (let i = 0; i < 2; i++) assert.equal(ok(await idx.vectorizeNext()).indexed, 1);
        assert.equal(ok(idx.embeddingStatus()).ready, true);
        assert.deepEqual(encoded, ["entry 2", "entry 1", "entry 2"]);
    } finally {
        idx.close();
    }
});

test("BC2 bookmarks survive reopen at the 65536 byte boundary with a current grant", async (t) => {
    const { opts } = privateStore(t);
    const h = host();
    h.text = "SQLite WAL " + "界".repeat(21840) + "xyz12";
    assert.equal(Buffer.byteLength(h.text), 65536);
    const first = openContextIndex(h, opts);
    let handle;
    try {
        ok(await first.ingest(event));
        const [hit] = ok(await first.search(q));
        handle = ok(await first.bookmark({ ref: hit.ref, revision: hit.revision, startByte: 0, endByte: 65536 }));
    } finally {
        first.close();
    }
    const next = openContextIndex(h, opts);
    try {
        const pages: Uint8Array[] = [];
        type Page = Extract<Awaited<ReturnType<typeof next.loadBookmark>>, { ok: true }>["value"];
        for (let cursor: number = 0; cursor < 65536;) {
            const page: Page = ok(await next.loadBookmark({ ref: handle.ref, revision: 1, cursor }));
            assert.deepEqual(page.receipt, handle);
            assert.ok(page.bytes.length > 0 && page.bytes.length <= 4096);
            pages.push(page.bytes);
            cursor += page.bytes.length;
            assert.equal(page.nextByte, cursor < 65536 ? cursor : null);
        }
        assert.equal(pages.length, 17);
        assert.deepEqual(Buffer.concat(pages), Buffer.from(h.text));
        h.deny = "persist";
        assert.deepEqual(await next.loadBookmark({ ref: handle.ref }), {
            ok: false,
            code: "SCOPE_DENIED",
            retryable: false,
        });
        h.deny = "";
    } finally {
        next.close();
    }
    const changed = openContextIndex({ ...h, authorize: () => ({ ...h.authorize("open")!, version: 2 }) }, opts);
    try {
        assert.deepEqual(await changed.loadBookmark({ ref: handle.ref }), {
            ok: false,
            code: "INTEGRITY_ERROR",
            retryable: false,
        });
    } finally {
        changed.close();
    }
});
