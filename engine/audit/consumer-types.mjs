// Compile a separate ESM consumer. No package install, no execution of
// the fixture. The only paths supplied externally are Node and TypeScript.
import { readFileSync, writeFileSync, realpathSync, mkdtempSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, basename, join } from "node:path";
import ts from "typescript";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
const sha = (x) => createHash("sha256").update(x).digest("hex");
const text = (p) => readFileSync(p, "utf8").replaceAll("\r\n", "\n");
const [manifest] = JSON.parse(text(process.argv[2]));
const entry = "dist/index.d.ts";
const declaration = text(entry);
const current = process.argv[3] === "--current";
const compiled = current ? undefined : JSON.parse(text("audit/bundle-inputs.json")).outputs;
const files = manifest.files.map((f) => f.path);
assert.ok(files.includes(entry) && files.includes("package.json"));
if (compiled) {
    assert.deepEqual(files.filter((f) => f.endsWith(".js")).sort(), compiled.map((r) => r.file).sort());
    for (const row of compiled) assert.equal(sha(readFileSync(row.file)), row.sha256);
}
const imports = ts
    .preProcessFile(declaration, true, true)
    .importedFiles.map((m) => m.fileName)
    .sort();
const temp = realpathSync(tmpdir());
const folder = mkdtempSync(join(temp, "bc2-types-"));
const pkg = join(folder, "node_modules", "billion-context");
try {
    for (let dir = temp; ; dir = dirname(dir)) {
        assert.ok(!existsSync(join(dir, "node_modules")));
        if (dir === dirname(dir)) break;
    }
    mkdirSync(join(pkg, "dist"), { recursive: true });
    for (const path of ["package.json", "dist/index.js"])
        writeFileSync(join(pkg, path), readFileSync(path), { flag: "wx" });
    const fixture = text("audit/consumer-types.mts");
    const source = join(folder, "consumer.mts");
    const options = {
        strict: true,
        skipLibCheck: false,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        target: ts.ScriptTarget.ES2022,
        lib: ["lib.es2024.d.ts"],
        types: ["node"],
        typeRoots: [resolve("node_modules/@types")],
        paths: { typescript: [resolve("node_modules/typescript/lib/typescript.d.ts")] },
        noEmit: true,
    };
    function compile(value) {
        writeFileSync(source, value);
        const program = ts.createProgram([source], options);
        const errors = ts.getPreEmitDiagnostics(program);
        return errors.map((d) => d.code);
    }
    const missing = compile(fixture);
    writeFileSync(join(pkg, entry), declaration, { flag: "wx" });
    const valid = compile(fixture);
    const rejections = compile(fixture.replace(/^.*@ts-expect-error.*$/gm, ""));
    const sources = Object.fromEntries(
        ["audit/consumer-types.mjs", "audit/consumer-types.mts", "tsup.config.ts", "package.json"].map((f) => [
            f,
            sha(text(f)),
        ]),
    );
    console.log(
        JSON.stringify({
            sources,
            node: process.version,
            ts: ts.version,
            entry,
            imports,
            sha256: sha(declaration),
            javascriptMatches: compiled?.length ?? null,
            files: files.length,
            missing,
            valid,
            rejections,
        }),
    );
} finally {
    assert.equal(realpathSync(folder), folder);
    assert.equal(dirname(folder), temp);
    assert.match(basename(folder), /^bc2-types-[a-zA-Z0-9]{6}$/);
    rmSync(folder, { recursive: true });
}
