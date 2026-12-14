// Report diagnostics in the inherited kernel tests separately from the
// upstream production-only typecheck. No upstream config is rewritten.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { evidenceAtPin } from "./file-evidence.ts";

const pin = "935d3ae3255da49070e7916de7e779a2847b4fe7";
const project = "audit/tsconfig.kernel-tests.json";
type Finding = [line: number, column: number, code: number];

export function collectFixtures() {
    const rows = evidenceAtPin().filter(row => row.path.startsWith("kernel/"));
    const changed = execFileSync("git", ["diff", "--no-ext-diff", "--no-textconv", "--name-only", pin, "--", "kernel/"], { encoding: "utf8" });
    assert.equal(changed, "", "kernel files differ from pin");
    const extra = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "--", "kernel/tests", "kernel/src"], { encoding: "utf8" });
    assert.equal(extra, "", "untracked kernel inputs");
    const files = rows.filter(row => /^kernel\/tests\/[^/]+\.test\.ts$/.test(row.path))
        .map(row => ({ path: row.path, oid: row.oid, lines: row.lines!, findings: [] as Finding[] }));
    assert.equal(files.length, 171);
    const byPath = new Map(files.map(file => [file.path, file]));
    const proc = spawnSync(process.execPath, ["./node_modules/typescript/bin/tsc", "--pretty", "false", "--project", project],
        { encoding: "utf8", maxBuffer: 8 * 1024 ** 2 });
    if (proc.error) throw proc.error;
    assert.ok(proc.status === 0 || proc.status === 2);
    assert.equal(proc.stderr, "");
    const codes: Record<string, number> = {};
    let count = 0;
    for (const raw of proc.stdout.split(/\r?\n/)) {
        if (!raw || /^\s/.test(raw)) continue;
        const match = raw.match(/^(.+?)\((\d+),(\d+)\): error TS(\d+):/);
        assert.ok(match, "unexpected compiler output outside a file");
        const file = byPath.get(match[1].replaceAll("\\", "/"));
        assert.ok(file, "diagnostic outside pinned fixtures");
        const [line, column, code] = match.slice(2).map(Number);
        assert.ok(line >= 1 && line <= file.lines && column > 0);
        file.findings.push([line, column, code]);
        codes[code] = (codes[code] ?? 0) + 1;
        count++;
    }
    assert.equal(proc.status, count ? 2 : 0);
    const version = (file: string) => JSON.parse(readFileSync("node_modules/" + file + "/package.json", "utf8")).version as string;
    return {
        pin, typescript: version("typescript"), nodeTypes: version("@types/node"),
        config: createHash("sha256").update(readFileSync(project, "utf8").replaceAll("\r\n", "\n")).digest("hex"),
        exit: proc.status, total: files.length, affected: files.filter(file => file.findings.length > 0).length,
        count, codes, files,
    };
}

if (import.meta.main) {
    const args = process.argv.slice(2);
    assert.ok(args.length === 1 && ["--report", "--check"].includes(args[0]));
    const report = collectFixtures();
    if (args[0] === "--report") console.log(JSON.stringify(report));
    else {
        const saved = JSON.parse(readFileSync("audit/kernel-fixtures.json", "utf8"));
        assert.deepEqual(report, saved, "fixture baseline changed");
        console.log(JSON.stringify({ tests: report.total, affected: report.affected, diagnostics: report.count }));
    }
    process.exitCode = report.exit;
}
