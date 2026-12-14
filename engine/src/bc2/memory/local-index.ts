import { addJobs, checkJobs } from "../compression/summary-jobs.js";
import { addClaimArchive, readClaimArchive } from "./claim-archive.js";
import { addSummaries, checkSummaries } from "../compression/summary-dag.js";
import { addVectors, checkVectors } from "../retrieval/vector-index.js";
import { createHash, randomUUID } from "node:crypto";
import {
    closeSync,
    lstatSync,
    openSync,
    realpathSync,
    linkSync,
    unlinkSync,
    copyFileSync,
    constants,
    readSync,
    fsyncSync,
    fstatSync,
} from "node:fs";
import { join, isAbsolute, resolve, dirname } from "node:path";
import { openSqliteDatabase, type SqliteDatabase } from "../../storage/driver.js";
import { fail, type Membership } from "../security/scope-isolation.js";
import { addTombstones, checkHistory, initialize, revision } from "./episodic.js";

// Only an existing, canonical, private local directory owned and protected
// by the host. NTFS ACLs and local volume selection are host responsibilities.
function privatePath(root: string, scope: Membership, mode: "live" | "archive" | "destination" = "live") {
    try {
        if (
            typeof root !== "string" ||
            root.length > 2048 ||
            !isAbsolute(root) ||
            resolve(root) !== root ||
            dirname(root) === root ||
            root.startsWith("\\\\") ||
            root.startsWith("//") ||
            realpathSync.native(root) !== root
        )
            fail("SCOPE_DENIED");
        for (let path = root; dirname(path) !== path; path = dirname(path)) {
            const info = lstatSync(path);
            if (!info.isDirectory() || info.isSymbolicLink()) fail("SCOPE_DENIED");
            if (
                path === root &&
                process.platform !== "win32" &&
                (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
            )
                fail("SCOPE_DENIED");
        }
        const hash = createHash("sha256")
            .update(JSON.stringify([1, scope.scopeId, scope.sessionId]))
            .digest("hex");
        const file = join(root, "bc2-" + hash + (mode === "archive" ? ".snapshot" : ".sqlite"));
        const known = lstatSync(file, { throwIfNoEntry: false });
        for (const suffix of ["", "-wal", "-shm", "-journal"]) {
            const info = lstatSync(file + suffix, { throwIfNoEntry: false });
            if (!info) continue;
            if (
                !known ||
                (mode !== "live" && !!suffix) ||
                !info.isFile() ||
                info.isSymbolicLink() ||
                info.nlink !== 1 ||
                info.size > 128 * 1024 * 1024 ||
                (process.platform !== "win32" && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))
            )
                fail("SCOPE_DENIED");
        }
        if (mode === "live" && !known) closeSync(openSync(file, "wx", 0o600));
        return { file, fresh: !known };
    } catch {
        fail("SCOPE_DENIED");
    }
}
function scalar(db: SqliteDatabase, setting: string) {
    return Object.values(db.prepare("PRAGMA " + setting).get() as Record<string, unknown>)[0];
}
function schema(db: SqliteDatabase) {
    return JSON.stringify(
        db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name LIMIT 64").all(),
    );
}
function validate(db: SqliteDatabase, scope: Membership) {
    const version = scalar(db, "user_version");
    if (typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > 6 || scalar(db, "journal_mode") !== "wal")
        fail("INTEGRITY_ERROR");
    // Compare DDL including the FTS shadow tables against the same engine.
    const reference = openSqliteDatabase(":memory:").db;
    try {
        initialize(reference, scope);
        if (version === 2) addTombstones(reference);
        if (version === 3) addVectors(reference);
        if (version === 4) addSummaries(reference);
        if (version === 5) addJobs(reference);
        if (version === 6) addClaimArchive(reference);
        if (schema(reference) !== schema(db)) fail("INTEGRITY_ERROR");
    } finally {
        reference.close();
    }
    if (scalar(db, "quick_check(1)") !== "ok" || db.prepare("PRAGMA foreign_key_check").get()) fail("INTEGRITY_ERROR");
    checkHistory(db, scope);
    if (version >= 3) checkVectors(db, scope);
    if (version >= 4) checkSummaries(db, scope);
    if (version >= 5) checkJobs(db, scope);
    if (version >= 6) readClaimArchive(db, scope);
}
export function localIndex(scope: Membership, root?: string) {
    const { file, fresh } = root === undefined ? { file: ":memory:", fresh: true } : privatePath(root, scope);
    return connect(scope, file, fresh);
}
function connect(scope: Membership, file: string, fresh: boolean) {
    let db: SqliteDatabase | undefined;
    let validating = false;
    try {
        db = openSqliteDatabase(file).db;
        const connection = db;
        if (file !== ":memory:") {
            db.exec(
                "PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=100; PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=ON; PRAGMA locking_mode=EXCLUSIVE;",
            );
            if (fresh && scalar(db, "journal_mode=WAL") !== "wal") fail("INDEX_DEGRADED");
            db.exec("PRAGMA synchronous=FULL;");
            if (
                scalar(db, "locking_mode") !== "exclusive" ||
                scalar(db, "foreign_keys") !== 1 ||
                scalar(db, "synchronous") !== 2
            )
                fail("INDEX_DEGRADED");
        }
        if (fresh) initialize(db, scope);
        else
            db.transaction(() => {
                validating = true;
                validate(connection, scope);
            });
        return db;
    } catch {
        try {
            db?.close();
        } catch {
            /* Fail without exposing the private path. */
        }
        fail(validating ? "INTEGRITY_ERROR" : "INDEX_DEGRADED");
    }
}

interface Manifest {
    readonly schema: 1;
    readonly revision: number;
    readonly sha256: string;
    readonly bytes: number;
}
export interface Recovery {
    readonly backupDirectory: string;
    readonly privateDirectory: string;
    // Trusted current external checkpoint, never read from the archive itself.
    currentManifest(scope: Membership): Manifest | null;
}

function fingerprint(file: string) {
    const fd = openSync(file, "r+");
    try {
        const bytes = fstatSync(fd).size;
        if (!bytes || bytes > 128 * 1024 * 1024) fail("INTEGRITY_ERROR");
        fsyncSync(fd);
        const buffer = Buffer.allocUnsafe(65536);
        const hash = createHash("sha256");
        for (let left = bytes; left > 0;) {
            const n = readSync(fd, buffer, 0, Math.min(buffer.length, left), null);
            if (!n) fail("INTEGRITY_ERROR");
            hash.update(buffer.subarray(0, n));
            left -= n;
        }
        return { bytes, sha256: hash.digest("hex") };
    } finally {
        closeSync(fd);
    }
}

function verifyFile(file: string, scope: Membership, expected: number) {
    const db = connect(scope, file, false);
    try {
        if (revision(db, scope) !== expected) fail("INTEGRITY_ERROR");
    } finally {
        db.close();
    }
}

export async function snapshot(
    db: SqliteDatabase,
    scope: Membership,
    root: string,
    check: () => void,
): Promise<Manifest> {
    check();
    if (!db.backupFile) fail("INDEX_DEGRADED");
    const { file, fresh } = privatePath(root, scope, "archive");
    if (!fresh) fail("SCOPE_DENIED");
    const rev = revision(db, scope);
    const temp = file + "." + randomUUID() + ".partial";
    closeSync(openSync(temp, "wx", 0o600));
    try {
        try {
            await db.backupFile(temp);
        } catch {
            fail("INDEX_DEGRADED");
        }
        check();
        if (revision(db, scope) !== rev) fail("STALE_REVISION");
        verifyFile(temp, scope, rev);
        const result = { schema: 1 as const, revision: rev, ...fingerprint(temp) };
        check();
        // Publish only after validation. A pre-existing path cannot be replaced.
        linkSync(temp, file);
        return Object.freeze(result);
    } finally {
        unlinkSync(temp);
    }
}

export function recover(scope: Membership, options: Recovery, check: () => void) {
    function checkpoint() {
        check();
        try {
            const value = options.currentManifest(scope);
            if (
                value?.schema === 1 &&
                Number.isSafeInteger(value.revision) &&
                value.revision >= 0 &&
                Number.isSafeInteger(value.bytes) &&
                typeof value.sha256 === "string" &&
                /^[a-f0-9]{64}$/.test(value.sha256)
            ) {
                const { revision, sha256, bytes } = value;
                return { revision, sha256, bytes };
            }
        } catch {
            /* No source details. */
        }
        fail("SCOPE_DENIED");
    }
    const deadline = performance.now() + 30000;
    const expected = checkpoint();
    const archive = privatePath(options.backupDirectory, scope, "archive");
    const target = privatePath(options.privateDirectory, scope, "destination");
    if (archive.fresh) fail("SOURCE_GONE");
    if (!target.fresh) fail("SCOPE_DENIED");
    const temp = target.file + "." + randomUUID() + ".partial";
    copyFileSync(archive.file, temp, constants.COPYFILE_EXCL);
    try {
        const copied = fingerprint(temp);
        if (copied.bytes !== expected.bytes || copied.sha256 !== expected.sha256) fail("INTEGRITY_ERROR");
        verifyFile(temp, scope, expected.revision);
        if (fingerprint(temp).sha256 !== expected.sha256) fail("INTEGRITY_ERROR");
        const current = checkpoint();
        if (
            current.sha256 !== expected.sha256 ||
            current.revision !== expected.revision ||
            current.bytes !== expected.bytes
        )
            fail("STALE_REVISION");
        check();
        if (performance.now() >= deadline) fail("BUDGET_EXCEEDED");
        linkSync(temp, target.file);
        return { revision: expected.revision };
    } finally {
        unlinkSync(temp);
    }
}
