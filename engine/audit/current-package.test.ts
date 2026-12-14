import test from "node:test";
import assert from "node:assert/strict";
import { validateManifest, validateConsumers, validatePostbuild, validatePackedImports } from "./current-package.mjs";
const pkg = {
    name: "synthetic",
    exports: { ".": "./dist/host.js", "./bc2": "./dist/index.js" },
    main: "dist/index.js",
    bin: { bili: "./dist/index.js" },
    pi: { extensions: ["./dist/agent/billion-context.js"] },
    dsh: { bundle: { patch: "./patch.yml" } },
};
const names = [
    "package.json",
    "LICENSE",
    "NOTICE",
    "THIRD_PARTY_NOTICES",
    "dist/index.js",
    "dist/index.d.ts",
    "dist/host.js",
    "dist/agent/billion-context.js",
    "dist/agent/pi-native.js",
    "dist/inline-engine.js",
    "dist/registry-snapshot.json",
    "dist/build-info.json",
    "patch.yml",
    "dist/chunks/bili-NEW.js",
];
const manifest = (paths: string[]) => [
    { name: pkg.name, entryCount: paths.length, files: paths.map((path) => ({ path, size: 1 })) },
];
test("literal imports must resolve inside packaged dist even when a lazy file exists on disk", () => {
    const files = new Map([
        ["dist/agent/entry.js", 'import "../chunks/a.js"; export * from "../chunks/a.js";'],
        ["dist/chunks/a.js", 'function later(){return import("./b.js")} /* import("./doc.js") */'],
        ["dist/chunks/b.js", 'require("./a.js"); const other = "import(\\\"./text.js\\\")"; import(opaque);'],
    ]);
    const read = (path: string) => files.get(path)!;
    const check = (paths = [...files.keys()]) => validatePackedImports(manifest(paths)[0], read);
    assert.deepEqual(check(), { modules: 3, relativeImports: 4 });
    for (const omitted of ["dist/chunks/a.js", "dist/chunks/b.js"]) {
        assert.throws(() => check([...files.keys()].filter((p) => p !== omitted)), /unpacked import/);
    }
    for (const code of [
        'export { x } from "./missing.js"',
        'import "./Missing.js"',
        'const f=()=>import(`./missing.js`)',
        'require("./missing.js")',
        'import "../../package.json"',
    ]) {
        files.set("dist/agent/entry.js", code);
        assert.throws(() => check([...files.keys(), "package.json"]), /unpacked import/);
    }
    files.set("dist/agent/entry.js", "import {");
    assert.throws(() => check(), /invalid JavaScript/);
});
test("the Pi extension cannot silently move away from the stable shim", () => {
    const changed = { ...pkg, pi: { extensions: ["./dist/agent/pi-native.js"] } };
    assert.throws(() => validateManifest(changed, manifest(names)));
});
test("empty postbuild outputs cannot satisfy the package contract", () => {
    for (const name of names.filter((p) => p.startsWith("dist/"))) {
        const listing = manifest(names);
        listing[0].files.find((item) => item.path === name)!.size = 0;
        assert.throws(() => validateManifest(pkg, listing), name);
    }
});
test("postbuild bytes and stamp are checked without pinning a prior build", () => {
    const snapshot = Buffer.from('{"version":1}\r\n');
    const stamp = { commit: "0123abcd-dirty", channel: "dev", builtAt: "2026-12-14T01:02:03.456Z" };
    const outputs = {
        shim: 'export { default } from "./pi-native.js";\n',
        snapshot,
        source: Buffer.from(snapshot),
        stamp,
    };
    validatePostbuild(outputs);
    validatePostbuild({ ...outputs, stamp: { ...stamp, commit: "unknown", channel: "pr-127" } });
    for (const change of [
        { shim: 'export { default } from "./other.js";\n' },
        { snapshot: Buffer.from('{"version":1}\n') },
        { snapshot: Buffer.from('{"version":2}\r\n') },
        { stamp: { ...stamp, builtAt: "2026-02-31T00:00:00.000Z" } },
        { stamp: { ...stamp, commit: "bad" } },
        { stamp: { ...stamp, channel: "dev\nextra" } },
        { stamp: { ...stamp, channel: null } },
    ]) assert.throws(() => validatePostbuild({ ...outputs, ...change }));
});
test("current package gates do not bind JS names or counts to the historical snapshot", () => {
    assert.doesNotThrow(() => validateManifest(pkg, manifest(names)));
    assert.doesNotThrow(() => validateManifest(pkg, manifest(names.concat("dist/chunks/next.js"))));
    for (const name of names.slice(0, -1))
        assert.throws(() => validateManifest(pkg, manifest(names.filter((p) => p !== name))));
    for (const path of [
        "../out",
        "dist/../out",
        "dist/code.js.map",
        "audit/README.md",
        "docs/bc2/originale/data",
        "tmp/run",
        "src/test.ts",
        "kernel/README.md",
        "pi-subagents/README.md",
        "node_modules/app/index.js",
        "dist/index.js",
    ])
        assert.throws(() => validateManifest(pkg, manifest([...names, path])));
});
test("current consumers fail on missing types, disabled negative controls and changed smoke outcomes", () => {
    const host = {
        entry: "dist/index.js",
        plugin: "dist/agent/dsh-native.js",
        packed: 82,
        api: [
            "compareContextRuns",
            "createByteBpeCounter",
            "createContextOrchestrator",
            "openContextIndex",
            "openRepositoryIndex",
            "restoreContextIndex",
        ],
        outcome: { recovered: 4 },
        installedDependencies: 0,
    };
    const ts = {
        entry: "dist/index.d.ts",
        files: 82,
        missing: [7016],
        valid: [],
        rejections: [2339, 2339, 2353, 2322, 2339],
        imports: ["http", "stream", "typescript"],
    };
    const check = (h = host, d = ts) => validateConsumers(82, h, d, host.outcome);
    assert.doesNotThrow(() => check());
    for (const change of [
        { files: 81 },
        { missing: [] },
        { valid: [7006] },
        { rejections: [] },
        { imports: ["./missing.js"] },
    ])
        assert.throws(() => check(host, { ...ts, ...change }));
    for (const change of [
        { api: [] },
        { outcome: { recovered: 0 } },
        { installedDependencies: 1 },
        { packed: 79 },
        { plugin: "dist/index.js" },
    ])
        assert.throws(() => check({ ...host, ...change }));
});
