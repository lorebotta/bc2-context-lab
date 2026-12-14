// Static imports of the five package entrypoints at the audited revision.
// Original blobs are data. No package code, tsconfig or build hook is run.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import ts from "typescript";
import { evidenceAtPin } from "./file-evidence.ts";

const pin = "935d3ae3255da49070e7916de7e779a2847b4fe7";
type Rows = ReturnType<typeof evidenceAtPin>;
const entries = new Map([
    ["acp-kernel", "kernel/src/index.ts"],
    ["acp-kernel/wire", "kernel/src/wire/index.ts"],
    ["acp-kernel/panel", "kernel/src/panel/index.ts"],
    ["acp-kernel/persist", "kernel/src/persist/index.ts"],
    ["billion-context-pi-subagents", "pi-subagents/src/index.ts"],
]);
type Site = { test: string; spec: string; entry: string; importLine: number };
type Link = Site & { source: string; line: number; name: string; typeOnly: boolean; reviewedLine?: number };
type Gap = Site & { reason: string; name?: string; typeOnly?: boolean };

function readBlobs(rows: Rows) {
    const tree = execFileSync("git", ["ls-tree", "-r", "-z", pin]).toString().split("\0");
    const objects = new Map(tree.filter(Boolean).map(line => {
        const [meta, path] = line.split("\t");
        return [path, meta.split(" ")[2]];
    }));
    const ids = rows.map(row => {
        assert.equal(row.pin, pin);
        assert.equal(row.oid, objects.get(row.path), row.path);
        return row.oid;
    });
    const data = execFileSync("git", ["cat-file", "--batch"], {
        input: ids.join("\n") + "\n", maxBuffer: 100 * 1024 ** 2,
    });
    const blobs = new Map<string, string>();
    let cursor = 0;
    for (const row of rows) {
        const end = data.indexOf(10, cursor);
        assert.equal(data.toString("ascii", cursor, end), [row.oid, "blob", row.bytes].join(" "));
        const content = data.subarray(end + 1, end + 1 + row.bytes);
        assert.equal(createHash("sha256").update(content).digest("hex"), row.sha256, row.path);
        blobs.set(row.path, content.toString("utf8"));
        cursor = end + 2 + row.bytes;
        assert.equal(data[cursor - 1], 10);
    }
    assert.equal(cursor, data.length);
    return blobs;
}

const root = "/pin/";
function exportsAtPin(blobs: Map<string, string>) {
    const host: ts.CompilerHost = {
        fileExists: file => file.startsWith(root) && blobs.has(file.slice(root.length)),
        readFile: file => file.startsWith(root) ? blobs.get(file.slice(root.length)) : undefined,
        getSourceFile(file, target) {
            const code = this.readFile(file);
            return code === undefined ? undefined : ts.createSourceFile(file, code, target, true);
        },
        getDefaultLibFileName: () => "",
        getCurrentDirectory: () => root,
        getCanonicalFileName: name => name,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => "\n",
        writeFile: () => { throw new Error("read-only"); },
        resolveModuleNames(names, containing) {
            return names.map(name => {
                const file = name.startsWith(".") ? posix.resolve(posix.dirname(containing), name)
                    : entries.has(name) ? root + entries.get(name) : "";
                if (!file.startsWith(root)) return;
                const base = file.replace(/\.js$/, "");
                const target = [base, base + ".ts", base + "/index.ts"].find(path => this.fileExists(path));
                if (target) return { resolvedFileName: target, extension: ts.Extension.Ts };
            });
        },
    };
    const program = ts.createProgram([...entries.values()].map(file => root + file), {
        noLib: true, types: [], noEmit: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
    }, host);
    const checker = program.getTypeChecker();
    const declarations = new Map<string, { source: string; line: number }[]>();
    for (const [spec, path] of entries) {
        const source = program.getSourceFile(root + path);
        assert.ok(source, path);
        const symbol = checker.getSymbolAtLocation(source);
        assert.ok(symbol, path);
        for (const item of checker.getExportsOfModule(symbol)) {
            const target = item.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(item) : item;
            const sites = (target.declarations ?? []).map(decl => {
                const file = decl.getSourceFile();
                assert.ok(file.fileName.startsWith(root));
                return { source: file.fileName.slice(root.length), line: file.getLineAndCharacterOfPosition(decl.getStart(file)).line + 1 };
            });
            declarations.set(spec + "#" + item.name, sites);
        }
    }
    return declarations;
}

// Only static object keys and positions are evidence. A spread before a
// Promise.all slot can change its index, so don't try to infer that case.
function dynamicNames(call: ts.CallExpression): string[] | undefined {
    let node: ts.Node = call;
    let index: number | undefined;
    if (ts.isArrayLiteralExpression(node.parent)) {
        const array = node.parent;
        const batch = array.parent;
        if (!ts.isCallExpression(batch) || batch.arguments[0] !== array || !ts.isPropertyAccessExpression(batch.expression)
            || !ts.isIdentifier(batch.expression.expression) || batch.expression.expression.text !== "Promise"
            || batch.expression.name.text !== "all" || array.elements.some(ts.isSpreadElement)) return;
        index = array.elements.indexOf(call);
        node = batch;
    }
    if (ts.isAwaitExpression(node.parent)) node = node.parent;
    else if (!ts.isIdentifier(call.expression) || call.expression.text !== "require") return;
    const declaration = node.parent;
    if (!ts.isVariableDeclaration(declaration) || declaration.initializer !== node) return;
    let pattern = declaration.name;
    if (index !== undefined) {
        if (!ts.isArrayBindingPattern(pattern)) return;
        const binding = pattern.elements[index];
        if (!binding || !ts.isBindingElement(binding) || binding.dotDotDotToken) return;
        pattern = binding.name;
    }
    if (!ts.isObjectBindingPattern(pattern)) return;
    const names: string[] = [];
    for (const element of pattern.elements) {
        const key = element.propertyName ?? element.name;
        if (element.dotDotDotToken || (!ts.isIdentifier(key) && !ts.isStringLiteral(key))) return;
        names.push(key.text);
    }
    return names;
}

// The only namespace import at this pin is indexed by two reviewed tables
// (lines 455–466) and two explicit property reads. Bind those literals only.
// A change of blob or missing review must invalidate this exception.
function reviewedKeys(row: Rows[number], file: ts.SourceFile, alias: string) {
    if (row.path !== "tests/wire-contract.test.ts" || row.oid !== "0fad7d170b9756412d92895e72ac0d66fc711718" || alias !== "K") return;
    for (const [first, last] of [[29, 29], [434, 467], [567, 567]]) {
        assert.ok(row.reviewed.some(([a, b]) => a <= first && b >= last), "missing namespace review");
    }
    const keys: { name: string; line: number }[] = [];
    function inspect(node: ts.Node) {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
            ["KERNEL_ARRAYS", "KERNEL_INDIVIDUALS"].includes(node.name.text)) {
            assert.ok(node.initializer && ts.isArrayLiteralExpression(node.initializer));
            for (const tuple of node.initializer.elements) {
                assert.ok(ts.isArrayLiteralExpression(tuple) && ts.isStringLiteral(tuple.elements[0]));
                keys.push({ name: tuple.elements[0].text, line: file.getLineAndCharacterOfPosition(tuple.getStart(file)).line + 1 });
            }
        }
        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === alias) {
            keys.push({ name: node.name.text, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
        }
        ts.forEachChild(node, inspect);
    }
    inspect(file);
    assert.equal(new Set(keys.map(key => key.name)).size, 32);
    return keys;
}

// Preserve unresolved forms as evidence gaps. A namespace or side-effect
// import cannot establish that every export is used.
export function packageOrigins(rows: Rows) {
    const byPath = new Map(rows.map(row => [row.path, row]));
    const targets = new Set([...entries.values()].flatMap(path => byPath.get(path)!.directTests));
    const blobs = readBlobs(rows.filter(r => targets.has(r.path) || /^(kernel|pi-subagents)\/src\/.*\.ts$/.test(r.path)));
    const declarations = exportsAtPin(blobs);
    const links: Link[] = [];
    const unresolved: Gap[] = [];
    const packages = new Map([...entries].map(([spec, entry]) => [entry, spec]));
    for (const test of [...targets].sort()) {
        const file = ts.createSourceFile(test, blobs.get(test)!, ts.ScriptTarget.ESNext, true);
        function specifier(name: string) {
            if (entries.has(name)) return name;
            if (!name.startsWith(".")) return;
            return packages.get(posix.join(posix.dirname(test), name).replace(/\.js$/, ".ts"));
        }
        const pending = new Set(byPath.get(test)!.imports.filter(name => specifier(name)));
        function visit(node: ts.Node) {
            if (ts.isStringLiteral(node)) {
                const spec = node.text;
                const pkg = specifier(spec);
                if (!pkg) return;
                const entry = entries.get(pkg)!;
                const parent = node.parent;
                const imports = ts.isImportDeclaration(parent) && parent.moduleSpecifier === node;
                const exports = ts.isExportDeclaration(parent) && parent.moduleSpecifier === node;
                const dynamic = ts.isCallExpression(parent) && parent.arguments[0] === node
                    && (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
                        (ts.isIdentifier(parent.expression) && parent.expression.text === "require"));
                const typeImport = ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent);
                if (!imports && !exports && !dynamic && !typeImport) return;
                const site: Site = { test, spec, entry, importLine: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 };
                pending.delete(spec);
                const bind = (name: string, typeOnly: boolean, reviewedLine?: number) => {
                    const sites = declarations.get(pkg + "#" + name);
                    if (!sites?.length) unresolved.push({ ...site, name, typeOnly, reason: "missing declaration" });
                    else for (const decl of sites) links.push({ ...site, name, typeOnly, ...decl, reviewedLine });
                };
                if (dynamic) {
                    const names = dynamicNames(parent);
                    if (names?.length) for (const name of names) bind(name, false);
                    else unresolved.push({ ...site, reason: "dynamic load" });
                    return;
                }
                if (typeImport) {
                    const type = parent.parent;
                    if (ts.isImportTypeNode(type) && type.qualifier && ts.isIdentifier(type.qualifier)) bind(type.qualifier.text, true);
                    else unresolved.push({ ...site, reason: "import type expression" });
                    return;
                }
                const clause = imports ? parent.importClause : undefined;
                if (clause?.name) bind("default", clause.isTypeOnly);
                const named = exports ? parent.exportClause : clause?.namedBindings;
                if (named && (ts.isNamedImports(named) || ts.isNamedExports(named)) && named.elements.length) {
                    for (const element of named.elements) {
                        bind((element.propertyName ?? element.name).text, ts.isTypeOnlyImportOrExportDeclaration(element));
                    }
                } else if (named && ts.isNamespaceImport(named)) {
                    const keys = reviewedKeys(byPath.get(test)!, file, named.name.text);
                    if (keys) for (const key of keys) bind(key.name, false, key.line);
                    else unresolved.push({ ...site, reason: "namespace" });
                } else if (named || !clause?.name) {
                    unresolved.push({ ...site, reason: named ? "namespace" : "unnamed import or export" });
                }
            } else ts.forEachChild(node, visit);
        }
        visit(file);
        for (const spec of pending) unresolved.push({ test, spec, entry: entries.get(specifier(spec)!)!, importLine: 0, reason: "lexical only" });
    }
    return { links, unresolved };
}

export function summarizeOrigins(data: ReturnType<typeof packageOrigins>) {
    const { links, unresolved } = data;
    const distinct = (key: (link: Link) => string) => new Set(links.map(key)).size;
    return {
        pin, typescript: ts.version, packages: entries.size, tests: distinct(x => x.test),
        sources: distinct(x => x.source), pairs: distinct(x => x.test + "\0" + x.source),
        declarations: distinct(x => [x.source, x.line, x.name].join("\0")),
        links: links.length, typeOnly: links.filter(x => x.typeOnly).length,
        reviewedKeys: links.filter(x => x.reviewedLine).length,
        unresolved: unresolved.length, digest: createHash("sha256").update(JSON.stringify(data)).digest("hex"),
    };
}

if (import.meta.main) {
    const args = process.argv.slice(2);
    const rows = evidenceAtPin();
    const data = packageOrigins(rows);
    if (args.length === 1 && args[0] === "--summary") console.log(JSON.stringify(summarizeOrigins(data)));
    else if (args.length === 1 && args[0] === "--gaps") {
        for (const gap of data.unresolved) console.log(JSON.stringify(gap));
    } else {
        const [flag, path] = args;
        assert.ok(args.length === 2 && flag === "--file" && rows.some(r => r.path === path), "use --summary, --gaps or --file PATH");
        for (const hit of data.links) if (hit.source === path || hit.test === path) console.log(JSON.stringify(hit));
    }
}
