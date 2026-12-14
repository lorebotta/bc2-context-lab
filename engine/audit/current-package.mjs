import assert from "node:assert/strict";
import { posix } from "node:path";
import ts from "typescript";
const piShim = "./dist/agent/billion-context.js";

export function validateManifest(pkg, manifest) {
    assert.equal(manifest.length, 1);
    const [report] = manifest;
    assert.equal(report.name, pkg.name);
    assert.ok(pkg.pi.extensions.includes(piShim), "stable Pi entry missing");
    const names = new Set();
    for (const { path, size } of report.files) {
        assert.ok(Number.isSafeInteger(size) && size >= 0);
        if (path.startsWith("dist/")) assert.ok(size > 0, "empty distribution file");
        assert.ok(
            path.split("/").every((p) => /^[\p{L}\d_.-]+$/u.test(p) && p !== "." && p !== ".." && p !== "node_modules"),
        );
        assert.doesNotMatch(path, /^(?:audit|tmp|src|tests|kernel|pi-subagents|docs\/bc2)\/|\.map$/i);
        assert.ok(!names.has(path));
        names.add(path);
    }
    assert.equal(names.size, report.entryCount);
    for (const path of [
        "package.json",
        "LICENSE",
        "NOTICE",
        "THIRD_PARTY_NOTICES",
        "dist/index.d.ts",
        "dist/agent/pi-native.js",
        "dist/inline-engine.js",
        "dist/registry-snapshot.json",
        "dist/build-info.json",
        pkg.main,
        ...Object.values(pkg.exports),
        ...Object.values(pkg.bin),
        ...pkg.pi.extensions,
        pkg.dsh.bundle.patch,
    ]) {
        assert.ok(names.has(path.replace(/^\.\//, "")), path);
    }
}
export function validatePackedImports(report, read) {
    const paths = new Set(report.files.map(({ path }) => path));
    let modules = 0;
    let relativeImports = 0;
    for (const path of paths) {
        if (!path.startsWith("dist/") || !path.endsWith(".js")) continue;
        const source = ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
        assert.ok(!source.parseDiagnostics.length, "invalid JavaScript in " + path);
        modules++;
        function follow(spec) {
            if (!spec || !ts.isStringLiteralLike(spec) || !/^\.{1,2}\//.test(spec.text)) return;
            const target = posix.join(posix.dirname(path), spec.text);
            assert.ok(target.startsWith("dist/") && paths.has(target), "unpacked import in " + path);
            relativeImports++;
        }
        function visit(node) {
            if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) follow(node.moduleSpecifier);
            if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) && node.expression.text === "require"))) follow(node.arguments[0]);
            ts.forEachChild(node, visit);
        }
        visit(source);
    }
    return { modules, relativeImports };
}
export function validatePostbuild({ shim, snapshot, source, stamp }) {
    assert.ok(shim === 'export { default } from "./pi-native.js";\n', "unexpected Pi shim");
    assert.ok(snapshot.equals(source), "registry snapshot differs from source");
    assert.ok(typeof stamp.commit === "string" && /^(?:[0-9a-f]{8}(-dirty)?|unknown)$/i.test(stamp.commit), "invalid build commit");
    assert.ok(typeof stamp.channel === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(stamp.channel), "invalid build channel");
    assert.ok(typeof stamp.builtAt === "string" && new Date(stamp.builtAt).toISOString() === stamp.builtAt, "invalid build time");
}
export function validateConsumers(size, host, types, expected) {
    assert.equal(host.entry, "dist/index.js");
    assert.equal(host.plugin, "dist/agent/dsh-native.js");
    assert.equal(host.packed, size);
    assert.equal(host.installedDependencies, 0);
    assert.deepEqual(host.api, [
        "compareContextRuns",
        "createByteBpeCounter",
        "createContextOrchestrator",
        "openContextIndex",
        "openRepositoryIndex",
        "restoreContextIndex",
    ]);
    assert.deepEqual(host.outcome, expected);
    assert.equal(types.files, size);
    assert.equal(types.entry, "dist/index.d.ts");
    assert.deepEqual(types.imports, ["http", "stream", "typescript"]);
    assert.ok(types.missing.includes(7016));
    assert.deepEqual(types.valid, []);
    assert.deepEqual(types.rejections, [2339, 2339, 2353, 2322, 2339]);
}
