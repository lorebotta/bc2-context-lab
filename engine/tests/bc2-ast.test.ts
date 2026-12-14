import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    mkdtempSync,
    realpathSync,
    rmSync,
    writeFileSync,
    mkdirSync,
    symlinkSync,
    linkSync,
    renameSync,
} from "node:fs";
import { join, dirname, basename } from "node:path";
import { tmpdir } from "node:os";
import ts from "typescript";
import { openRepositoryIndex } from "../src/index.js";
function good<T>(r: { ok: true; value: T } | { ok: false; code: string }): T {
    if (!r.ok) assert.fail(r.code);
    return r.value;
}
const source =
    "// 🦀\r\nimport { decode } from './wire';\r\nexport function verifyJwt(value:string) {\r\n  return decode(value);\r\n}\r\n";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function setup(t: TestContext) {
    const parent = realpathSync.native(tmpdir());
    const dir = mkdtempSync(join(parent, "bc2-ast-"));
    t.after(() => {
        const absolute = realpathSync(dir);
        assert.equal(dirname(absolute), parent);
        assert.equal(absolute, dir);
        assert.ok(basename(dir).startsWith("bc2-ast-"));
        rmSync(dir, { recursive: true });
    });
    const root = join(dir, "checkout");
    mkdirSync(root);
    mkdirSync(join(root, "src"));
    const put = (path: string, text: string) => writeFileSync(join(root, path), text);
    put("src/auth.ts", source);
    put("src/wire.ts", "export const decode = (x:string)=>x;");
    const grant = { principalId: "p", scopeId: "a", sessionId: "s", version: 1 };
    const acl = { deny: "", allowed: true };
    const snapshot = { repoId: "repo1", commit: "a".repeat(40), overlayHash: "b".repeat(64) };
    const host = {
        root,
        typescript: ts,
        authorize(action: string) {
            return action === acl.deny ? null : grant;
        },
        currentSnapshot() {
            return snapshot;
        },
        allowFile() {
            return acl.allowed;
        },
    };
    return { host, root, dir, grant, acl, snapshot, put };
}
const files = ["src/auth.ts", "src/wire.ts"];
const request = { symbol: "verifyJwt" };
test("compiler AST resolves source bytes, syntactic calls and exact references with Unicode and CRLF", (t) => {
    const { host, snapshot } = setup(t);
    const repo = openRepositoryIndex(host);
    t.after(() => repo.close());
    assert.equal(good(repo.refresh(files)).symbols, 2);
    const [hit] = good(repo.find(request));
    assert.equal(hit.path, files[0]);
    assert.equal(hit.startByte, Buffer.byteLength(source.slice(0, source.indexOf("export"))));
    assert.equal(hit.startLine, 3);
    assert.equal(hit.endLine, 5);
    assert.equal(hit.commit, snapshot.commit);
    assert.equal(hit.overlayHash, snapshot.overlayHash);
    assert.equal(hit.citation, "repo1/src/auth.ts@" + snapshot.commit + ":L3-L5");
    assert.deepEqual(hit.calls, ["decode"]);
    assert.deepEqual(hit.imports, ["./wire"]);
    assert.equal(hit.resolution, "syntactic");
    const text = source.slice(source.indexOf("export")).trimEnd();
    assert.equal(hit.sha256, sha(text));
    assert.equal(Buffer.from(good(repo.load({ ref: hit.ref })).bytes).toString(), text);
    assert.equal(good(repo.refresh(files)).parsed, 0);
    assert.equal(repo.find({ symbol: "verifyjwt" }).ok, false);
    assert.equal(good(repo.find({ symbol: "decode" })).length, 1);
});
test("reject stale branch, dirty bytes, aliases and revoked files before returning symbols or source", (t) => {
    const { host, root, acl, snapshot, put } = setup(t);
    const repo = openRepositoryIndex(host);
    t.after(() => repo.close());
    good(repo.refresh(files));
    const [hit] = good(repo.find(request));
    const stale = { ok: false, code: "STALE_REVISION", retryable: true };
    snapshot.commit = "c".repeat(40);
    assert.deepEqual(repo.find(request), stale);
    assert.deepEqual(repo.load({ ref: hit.ref }), stale);
    good(repo.refresh(files));
    assert.equal(repo.load({ ref: hit.ref }).ok, false);
    const [second] = good(repo.find(request));
    put(files[0], source.replace("verifyJwt", "newName"));
    assert.deepEqual(repo.load({ ref: second.ref }), stale);
    assert.deepEqual(repo.find(request), stale);
    snapshot.overlayHash = "d".repeat(64);
    assert.equal(good(repo.refresh(files)).parsed, 1);
    assert.equal(repo.find(request).ok, false);
    renameSync(join(root, files[0]), join(root, "src/renamed.ts"));
    snapshot.overlayHash = "e".repeat(64);
    good(repo.refresh(["src/renamed.ts", files[1]]));
    assert.equal(good(repo.find({ symbol: "newName" }))[0].path, "src/renamed.ts");
    acl.allowed = false;
    assert.equal(repo.find({ symbol: "newName" }).ok, false);
    assert.equal(repo.refresh(files).ok, false);
    acl.allowed = true;
    acl.deny = "repo";
    assert.equal(repo.find({ symbol: "decode" }).ok, false);
});
test("deny traversal, excluded paths, symlink escape, hardlinks, credentials and oversized snapshots", (t) => {
    const { host, dir, root, put } = setup(t);
    const repo = openRepositoryIndex(host);
    t.after(() => repo.close());
    const external = join(dir, "external");
    mkdirSync(external);
    writeFileSync(join(external, "other.ts"), source);
    symlinkSync(external, join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    linkSync(join(external, "other.ts"), join(root, "alias.ts"));
    put("secret.ts", "const password='private_canary_421';");
    put("binary.ts", "a\0b");
    put("huge.ts", "a".repeat(131073));
    for (const file of [
        "../external/other.ts",
        "link/other.ts",
        "alias.ts",
        join(root, "src/auth.ts"),
        "src\\auth.ts",
        "secret.ts",
        "binary.ts",
        "huge.ts",
        "src/../src/auth.ts",
        "file:///tmp/file.ts",
        "vendor/auth.ts",
        "node_modules/core.ts",
        ".git/config.ts",
        "bundle.min.js",
    ]) {
        const reply = repo.refresh([file]);
        assert.equal(reply.ok, false, file);
        assert.equal(JSON.stringify(reply).includes("private_canary"), false);
    }
    assert.equal(repo.refresh(Array(257).fill("a.ts")).ok, false);
    assert.equal(repo.refresh([files[0], files[0]]).ok, false);
    assert.equal(repo.find({ ...request, scopeId: "other" } as typeof request).ok, false);
});
test("unsupported parse, shadow names and syntax errors do not run code or invent symbols", (t) => {
    const { host, put } = setup(t);
    put("invalid.ts", "function broken( {");
    put("demo.js", "throw Error('not executed'); class Reader { getName(){return 'ok'} }");
    const repo = openRepositoryIndex(host);
    t.after(() => repo.close());
    const result = good(repo.refresh(["demo.js", "invalid.ts"]));
    assert.equal(result.parseErrors, 1);
    assert.equal(repo.find({ symbol: "broken" }).ok, false);
    assert.equal(good(repo.find({ symbol: "Reader" }))[0].kind, "class");
    assert.equal(good(repo.find({ symbol: "getName" }))[0].kind, "method");
});
test("cross-project identical code yields disjoint refs, with fresh grants before and after the parser", (t) => {
    const { host, grant } = setup(t);
    const second = { ...grant, scopeId: "p2" };
    const a = openRepositoryIndex(host),
        b = openRepositoryIndex({ ...host, authorize: () => second });
    t.after(() => {
        a.close();
        b.close();
    });
    good(a.refresh(files));
    good(b.refresh(files));
    const [hit] = good(a.find(request));
    assert.equal(b.load({ ref: hit.ref }).ok, false);
    const parser = {
        ...ts,
        createSourceFile(...args: Parameters<typeof ts.createSourceFile>) {
            grant.version++;
            return ts.createSourceFile(...args);
        },
    };
    const c = openRepositoryIndex({ ...host, typescript: parser });
    t.after(() => c.close());
    assert.deepEqual(c.refresh(files), { ok: false, code: "SCOPE_DENIED", retryable: false });
});
test("permission change on one tracked file blocks membership probes even for a missing symbol", (t) => {
    const { host } = setup(t);
    let blocked = false;
    const repo = openRepositoryIndex({
        ...host,
        allowFile(_s, path) {
            return !blocked || path !== "src/auth.ts";
        },
    });
    t.after(() => repo.close());
    good(repo.refresh(files));
    blocked = true;
    for (const symbol of ["verifyJwt", "decode", "unknown"]) {
        assert.deepEqual(repo.find({ symbol }), { ok: false, code: "SCOPE_DENIED", retryable: false });
    }
});
test("parser-decoded credential indicators never become public import strings or symbol names", (t) => {
    const { host, put } = setup(t);
    put(
        "src/imports.ts",
        String.raw`import data from "s\x6b-UNSAFE_CANARY_321"; export function test(){ return data; }`,
    );
    const repo = openRepositoryIndex(host);
    t.after(() => repo.close());
    const reply = repo.refresh(["src/imports.ts"]);
    assert.equal(JSON.stringify(reply).includes("UNSAFE_CANARY"), false);
    assert.deepEqual(reply, { ok: false, code: "SCOPE_DENIED", retryable: false });
});
test("a failed refresh or parser exception cannot publish a partially indexed selection", (t) => {
    const { host, put } = setup(t);
    let fail = false;
    const api = {
        ...ts,
        createSourceFile(...args: Parameters<typeof ts.createSourceFile>) {
            if (fail) throw Error("PRIVATE");
            return ts.createSourceFile(...args);
        },
    };
    const repo = openRepositoryIndex({ ...host, typescript: api });
    t.after(() => repo.close());
    good(repo.refresh(files));
    put("src/new.ts", "export function newFunction() {}");
    fail = true;
    assert.deepEqual(repo.refresh(["src/new.ts"]), { ok: false, code: "INDEX_DEGRADED", retryable: true });
    assert.equal(good(repo.find(request)).length, 1);
    assert.equal(repo.find({ symbol: "newFunction" }).ok, false);
    assert.deepEqual(repo.refresh(files, AbortSignal.abort()), { ok: false, code: "CANCELLED", retryable: false });
});
test("trace follows named local imports and aliases, supports reverse test impact and stops on stale files", (t) => {
    const { host, put } = setup(t);
    put("src/auth.test.ts", "import {verifyJwt as verify} from './auth.js'; test('valid',()=>{verify('ok')});");
    put("src/unrelated.ts", "function unrelated(){return decode()}");
    const repo = openRepositoryIndex(host);
    t.after(() => repo.close());
    good(repo.refresh([...files, "src/auth.test.ts", "src/unrelated.ts"]));
    const [source] = good(repo.find({ symbol: "decode" }));
    const result = good(repo.trace({ ref: source.ref, direction: "callers" }));
    assert.equal(result.incomplete, false);
    assert.deepEqual(
        result.hits.map((hit) => [hit.depth, hit.evidence.path]),
        [
            [1, "src/auth.ts"],
            [2, "src/auth.test.ts"],
        ],
    );
    assert.equal(result.hits[1].evidence.kind, "test");
    assert.equal(result.hits[0].via, source.ref);
    assert.equal(result.hits[1].via, result.hits[0].evidence.ref);
    const reverse = good(repo.trace({ ref: result.hits[1].evidence.ref, direction: "callees" }));
    assert.equal(reverse.hits[1].evidence.ref, source.ref);
    put("src/auth.test.ts", "export function removed(){}");
    assert.deepEqual(repo.trace({ ref: source.ref, direction: "callers" }), {
        ok: false,
        code: "STALE_REVISION",
        retryable: true,
    });
});
test("trace caps fanout, excludes ambiguous bindings, rejects forged directions and cuts cycles", (t) => {
    const { host, put } = setup(t);
    put("src/loop.ts", "function left(){right()} function right(){left()} function leaf(){obj.left()}");
    put(
        "src/group.ts",
        "function root(){}\n" + Array.from({ length: 220 }, (_, i) => "function caller" + i + "(){root()}").join("\n"),
    );
    put(
        "src/overload.ts",
        "function multiple(x:number):number; function multiple(x:unknown){return 1} function use(){multiple(0)}",
    );
    const repo = openRepositoryIndex(host);
    t.after(() => repo.close());
    good(repo.refresh(["src/loop.ts", "src/group.ts", "src/overload.ts"]));
    const first = (symbol: string) => good(repo.find({ symbol }))[0].ref;
    const call = (symbol: string) => repo.trace({ ref: first(symbol), direction: "callers" });
    assert.deepEqual(
        good(call("left")).hits.map((x) => x.evidence.name),
        ["right"],
    );
    assert.equal(good(call("root")).incomplete, true);
    assert.equal(good(call("root")).hits.length, 20);
    assert.equal(call("multiple").ok, false);
    assert.equal(repo.trace({ ref: first("left"), direction: "execute" as "callers" }).ok, false);
    assert.equal(repo.trace({ ref: first("left"), direction: "callers" }, AbortSignal.abort()).ok, false);
});
test("large declaration loads contiguous bounded UTF-8 pages and rejects forged or stale cursors", (t) => {
    const { host, put } = setup(t);
    const repo = openRepositoryIndex(host);
    t.after(() => repo.close());
    const text = "export function big(){return '" + "🦀".repeat(9300) + "'}";
    put(files[0], text);
    good(repo.refresh(files));
    const [hit] = good(repo.find({ symbol: "big" }));
    const parts: Buffer[] = [];
    let cursor: number | undefined = undefined;
    let firstEnd = 0;
    for (let i = 0; i < 4; i++) {
        const page: Extract<ReturnType<typeof repo.load>, { ok: true }>["value"] = good(
            repo.load({ ref: hit.ref, cursor }),
        );
        const data = Buffer.from(page.bytes);
        assert.ok(data.length <= 16384 && data.length > 0);
        assert.equal(page.range.startByte, cursor ?? hit.startByte);
        assert.equal(page.range.endByte - page.range.startByte, data.length);
        assert.equal(sha(data.toString()), page.range.sha256);
        assert.deepEqual(Buffer.from(new TextDecoder("utf8", { fatal: true }).decode(data)), data);
        parts.push(data);
        if (page.nextByte === null) break;
        cursor = page.nextByte;
        if (i === 0) firstEnd = page.nextByte;
    }
    assert.equal(parts.length, 3);
    assert.equal(Buffer.concat(parts).toString(), text);
    for (const offset of [-1, firstEnd + 1, hit.endByte, 1.5, NaN])
        assert.equal(repo.load({ ref: hit.ref, cursor: offset }).ok, false);
    put(files[0], text + " ");
    assert.deepEqual(repo.load({ ref: hit.ref, cursor: firstEnd }), {
        ok: false,
        code: "STALE_REVISION",
        retryable: true,
    });
});

test("M14 descriptive search splits identifiers, cites the declaration and leaves exact search alone", (t) => {
    const { host, put } = setup(t);
    put(
        "src/auth.ts",
        source +
            "export function parseJWTHeader() {}\nexport function parse_Header() {}\nexport function 测试_函数() {}\n",
    );
    const repo = openRepositoryIndex(host);
    t.after(() => repo.close());
    good(repo.refresh(files));
    const q = { query: "parse JWT header for auth" };
    const results = good(repo.searchSymbols(q));
    assert.deepEqual(
        results.map((r) => r.name),
        ["parseJWTHeader", "parse_Header", "verifyJwt"],
    );
    const hit = good(repo.find({ symbol: "parseJWTHeader" }))[0];
    assert.deepEqual(results[0], hit);
    assert.deepEqual(good(repo.searchSymbols({ query: "parseJWTHeader" }))[0], hit);
    assert.equal(good(repo.searchSymbols({ query: "测试 函数" }))[0].name, "测试_函数");
    assert.equal(good(repo.searchSymbols({ query: "auth verify" }))[0].name, "verifyJwt");
    assert.equal(sha(Buffer.from(good(repo.load({ ref: hit.ref })).bytes).toString()), hit.sha256);
    assert.deepEqual(repo.find({ symbol: q.query }), { ok: false, code: "NO_MATCH", retryable: false });
});

test("M14 descriptive search abstains on one shared term, rejects secret input, stale bytes, grants and cancellation", (t) => {
    const { host, acl, snapshot, put } = setup(t);
    const repo = openRepositoryIndex(host);
    t.after(() => repo.close());
    good(repo.refresh(files));
    const code = (query: string, signal?: AbortSignal) => {
        const r = repo.searchSymbols({ query }, signal);
        return r.ok ? "ok" : r.code;
    };
    for (const query of ["verify", "jwt jwt", "auth wire", "verify receipt", "verify jwt?", "verify.jwt"])
        assert.equal(code(query), "NO_MATCH", query);
    for (const query of ["verify jwt " + "sk-" + "a".repeat(12), "\u0000", "verify jwt\ud800"])
        assert.equal(code(query), "SCOPE_DENIED");
    assert.equal(code("x".repeat(513)), "BUDGET_EXCEEDED");
    assert.equal(code("verify jwt", AbortSignal.abort()), "CANCELLED");
    acl.allowed = false;
    assert.equal(code("absent result"), "SCOPE_DENIED");
    acl.allowed = true;
    acl.deny = "load";
    assert.equal(code("verify jwt"), "SCOPE_DENIED");
    acl.deny = "";
    put(files[0], source + "// changed");
    assert.equal(code("verify jwt"), "STALE_REVISION");
    snapshot.overlayHash = "e".repeat(64);
    assert.equal(code("absent result"), "STALE_REVISION");
});

test("M14 descriptive ranking keeps 20 stable ties regardless of file order and gives exact spelling priority", (t) => {
    const { host, put } = setup(t);
    const paths = Array.from({ length: 60 }, (_, i) => "src/z" + i + ".ts");
    for (const path of paths) put(path, "export function parse_header() {}");
    put(paths.at(-1)!, "export function parseHeader() {}");
    const repo = openRepositoryIndex(host);
    t.after(() => repo.close());
    good(repo.refresh(paths));
    const first = good(repo.searchSymbols({ query: "parseHeader" }));
    assert.equal(first.length, 20);
    assert.equal(first[0].name, "parseHeader");
    const ties = first.slice(1).map((r) => r.ref);
    assert.deepEqual(ties, [...ties].sort());
    good(repo.refresh(paths.reverse()));
    assert.deepEqual(good(repo.searchSymbols({ query: "parseHeader" })), first);
});

test("M14 rejects revocation of a different ranked file while reading a match", (t) => {
    const { host } = setup(t);
    let current = true,
        reads = -100;
    const repo = openRepositoryIndex({
        ...host,
        allowFile(_scope, path) {
            if (path === files[0] && ++reads === 3) current = false;
            return path === files[0] || current;
        },
    });
    t.after(() => repo.close());
    good(repo.refresh(files));
    reads = 0;
    const result = repo.searchSymbols({ query: "verify jwt" });
    assert.equal(result.ok ? "ok" : result.code, "SCOPE_DENIED");
});

test("M14 checks the catalog again on a miss and rejects nested changes of the selected files", (t) => {
    const { host, acl } = setup(t);
    const repo = openRepositoryIndex(host);
    t.after(() => repo.close());
    good(repo.refresh(files));
    const miss = repo.searchSymbols({
        get query() {
            acl.allowed = false;
            return "absent name";
        },
    });
    assert.equal(miss.ok ? "ok" : miss.code, "SCOPE_DENIED");
    acl.allowed = true;
    const changed = repo.searchSymbols({
        get query() {
            good(repo.refresh([files[1]]));
            return "verify jwt";
        },
    });
    assert.equal(changed.ok ? "ok" : changed.code, "STALE_REVISION");
});
