import { safeForContext } from "../security/memory-policy.ts";
import type ts from "typescript";
import { fail } from "../security/scope-isolation.ts";

export interface SymbolSpan {
    name: string;
    kind: "function" | "class" | "method" | "interface" | "type" | "test";
    startByte: number;
    endByte: number;
    startLine: number;
    endLine: number;
    calls: readonly string[];
}
export interface ParsedFile {
    symbols: SymbolSpan[];
    imports: readonly string[];
    parseError: boolean;
    bindings: Map<string, { path: string; imported: string } | null>;
    direct: Map<SymbolSpan, Set<string>>;
}

// The host supplies its trusted compiler. Only the syntax tree is built:
// no tsconfig, project plugins, emitted code, module resolution or type checker.
export function parseSymbols(api: typeof ts, path: string, text: string, tick: () => void): ParsedFile {
    const script = path.endsWith(".tsx")
        ? api.ScriptKind.TSX
        : path.endsWith(".jsx")
          ? api.ScriptKind.JSX
          : /\.[cm]?js$/.test(path)
            ? api.ScriptKind.JS
            : api.ScriptKind.TS;
    let file: ts.SourceFile;
    try {
        file = api.createSourceFile(path, text, api.ScriptTarget.Latest, false, script);
    } catch {
        fail("INDEX_DEGRADED");
    }
    const diagnostics = (file as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
    if (!diagnostics) fail("INDEX_DEGRADED");
    const bindings: ParsedFile["bindings"] = new Map();
    const direct: ParsedFile["direct"] = new Map();
    if (diagnostics.length) return { symbols: [], imports: [], parseError: true, bindings, direct };
    // Convert UTF-16 offsets to original UTF-8 once per file. Use the BOM
    // and CRLF bytes from the decoded source verbatim.
    const offsets = new Uint32Array(text.length + 1);
    for (let i = 0, bytes = 0; i < text.length;) {
        const point = text.codePointAt(i)!;
        bytes += point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4;
        i += point > 65535 ? 2 : 1;
        offsets[i] = bytes;
    }
    const symbols: SymbolSpan[] = [];
    const imports = new Set<string>();
    const calls: Array<Set<string>> = [];
    let visited = 0;
    function visit(node: ts.Node, owner: number, depth: number): void {
        if (++visited > 60000 || depth > 128) fail("BUDGET_EXCEEDED");
        if (visited % 512 === 0) tick();
        // TypeScript decodes escapes in string literals and identifiers.
        // Screen these forms too before exposing any symbol metadata.
        if ((api.isStringLiteralLike(node) || api.isIdentifier(node)) && !safeForContext(node.text))
            fail("SCOPE_DENIED");
        if (api.isImportDeclaration(node) && api.isStringLiteral(node.moduleSpecifier)) {
            const spec = node.moduleSpecifier.text;
            if (spec.length > 256 || imports.size >= 128) fail("BUDGET_EXCEEDED");
            imports.add(spec);
            const clause = node.importClause;
            const list = clause?.namedBindings;
            if (!clause?.isTypeOnly && list && api.isNamedImports(list)) {
                for (const entry of list.elements) {
                    if (entry.isTypeOnly) continue;
                    if (bindings.size >= 1024) fail("BUDGET_EXCEEDED");
                    const local = entry.name.text;
                    bindings.set(
                        local,
                        bindings.has(local) ? null : { path: spec, imported: entry.propertyName?.text ?? local },
                    );
                }
            }
        }
        let kind: SymbolSpan["kind"] | undefined;
        let name: ts.Node | undefined;
        if (
            owner < 0 &&
            api.isCallExpression(node) &&
            api.isIdentifier(node.expression) &&
            ["it", "test"].includes(node.expression.text) &&
            node.arguments.some((x) => api.isArrowFunction(x) || api.isFunctionExpression(x))
        ) {
            kind = "test";
            name = node.expression;
        } else if (api.isFunctionDeclaration(node)) {
            kind = "function";
            name = node.name;
        } else if (api.isMethodDeclaration(node)) {
            kind = "method";
            name = node.name;
        } else if (api.isClassDeclaration(node)) {
            kind = "class";
            name = node.name;
        } else if (api.isInterfaceDeclaration(node)) {
            kind = "interface";
            name = node.name;
        } else if (api.isTypeAliasDeclaration(node)) {
            kind = "type";
            name = node.name;
        } else if (
            api.isVariableDeclaration(node) &&
            node.initializer &&
            (api.isArrowFunction(node.initializer) || api.isFunctionExpression(node.initializer))
        ) {
            kind = "function";
            name = node.name;
        }
        if (kind && name && api.isIdentifier(name)) {
            if (symbols.length >= 512 || name.text.length > 256) fail("BUDGET_EXCEEDED");
            const start = node.getStart(file),
                end = node.getEnd();
            if (start < 0 || end > text.length || start >= end) fail("INTEGRITY_ERROR");
            owner = symbols.length;
            calls.push(new Set());
            symbols.push({
                kind,
                name: name.text,
                startByte: offsets[start],
                endByte: offsets[end],
                startLine: file.getLineAndCharacterOfPosition(start).line + 1,
                endLine: file.getLineAndCharacterOfPosition(end - 1).line + 1,
                calls: [],
            });
        }
        if (owner >= 0 && api.isCallExpression(node)) {
            const callee = node.expression;
            const target = api.isIdentifier(callee)
                ? callee.text
                : api.isPropertyAccessExpression(callee)
                  ? callee.name.text
                  : undefined;
            if (kind !== "test" && api.isIdentifier(callee)) {
                const span = symbols[owner];
                const list = direct.get(span) ?? new Set<string>();
                if (list.size >= 128 && !list.has(callee.text)) fail("BUDGET_EXCEEDED");
                list.add(callee.text);
                direct.set(span, list);
            }
            if (kind !== "test" && target && target.length <= 256 && calls[owner].size < 128) calls[owner].add(target);
        }
        api.forEachChild(node, (child) => visit(child, owner, depth + 1));
    }
    visit(file, -1, 0);
    for (let i = 0; i < symbols.length; i++) symbols[i].calls = Object.freeze([...calls[i]]);
    return { symbols, imports: Object.freeze([...imports]), parseError: false, bindings, direct };
}
