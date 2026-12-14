import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript";

function parse(path: string, text: string) {
    return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
}

export function productionGraph(files: ReadonlyMap<string, string>, entries: string[]) {
    const reached = new Set<string>();
    const pending = [...entries];
    while (pending.length) {
        const path = pending.pop()!;
        if (reached.has(path)) continue;
        const text = files.get(path);
        if (text === undefined) throw new Error("Missing entry " + path);
        reached.add(path);
        function follow(spec: ts.Node | undefined) {
            if (!spec || !ts.isStringLiteralLike(spec) || !spec.text.startsWith(".")) return;
            const candidate = posix.join(posix.dirname(path), spec.text).replace(/\.js$/, ".ts");
            for (const target of [candidate, candidate + ".ts", candidate + "/index.ts"]) {
                if (files.has(target)) {
                    pending.push(target);
                    return;
                }
            }
        }
        function visit(n: ts.Node) {
            if (ts.isImportDeclaration(n)) {
                const c = n.importClause;
                const bindings = c?.namedBindings;
                if (
                    !c?.isTypeOnly &&
                    (!bindings ||
                        c?.name ||
                        !ts.isNamedImports(bindings) ||
                        bindings.elements.some((el) => !el.isTypeOnly))
                )
                    follow(n.moduleSpecifier);
            } else if (ts.isExportDeclaration(n) && !n.isTypeOnly) {
                const c = n.exportClause;
                if (!c || !ts.isNamedExports(c) || c.elements.some((el) => !el.isTypeOnly)) follow(n.moduleSpecifier);
            } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword)
                follow(n.arguments[0]);
            ts.forEachChild(n, visit);
        }
        visit(parse(path, text));
    }
    return [...reached].sort();
}

export function checkoutGraph() {
    const paths = execFileSync("git", ["ls-files", "-z", "src/"])
        .toString()
        .split("\0")
        .filter((p) => p.endsWith(".ts") && !p.endsWith(".d.ts"));
    const files = new Map(paths.map((p) => [p, readFileSync(p, "utf8")] as const));
    const entries: string[] = [];
    const config = parse("tsup.config.ts", readFileSync("tsup.config.ts", "utf8"));
    function visit(n: ts.Node) {
        if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && n.name.text === "entry") {
            function collect(child: ts.Node) {
                if (ts.isStringLiteral(child) && files.has(child.text)) entries.push(child.text);
                ts.forEachChild(child, collect);
            }
            collect(n.initializer);
        }
        ts.forEachChild(n, visit);
    }
    visit(config);
    const reachable = productionGraph(files, entries);
    return { entries, reachable, unreachable: paths.filter((p) => !reachable.includes(p)) };
}
