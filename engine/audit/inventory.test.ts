import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

test("pin inventory covers every blob once and accounts for all bytes", () => {
    const rows = readdirSync("audit/ledger").flatMap(file =>
        readFileSync("audit/ledger/" + file, "utf8").trim().split("\n").map(line => JSON.parse(line)));
    assert.equal(rows.length, 2940);
    assert.equal(new Set(rows.map(r => r.path)).size, rows.length);
    assert.equal(rows.reduce((n, r) => n + r.bytes, 0), 69306477);
    for (const [prefix, count] of [["src/", 353], ["kernel/", 278], ["tests/", 1632]] as const)
        assert.equal(rows.filter(r => r.path.startsWith(prefix)).length, count);
    for (const row of rows) {
        assert.match(row.sha256, /^[a-f0-9]{64}$/);
        assert.match(row.oid, /^[a-f0-9]{40}$/);
        assert.ok(row.lines === null || Number.isSafeInteger(row.lines));
    }
});
test("line reviews are bound to pin blobs and limited to inspected ranges", t => {
    const reviews=JSON.parse(readFileSync("audit/reviews.json","utf8"));
    const rows = readdirSync("audit/ledger").flatMap(file =>
        readFileSync("audit/ledger/" + file, "utf8").trim().split("\n").map(line => JSON.parse(line)));
    const byPath=new Map(rows.map(r=>[r.path,r]));
    assert.ok(reviews.length>0);
    for(const review of reviews){
        const row=byPath.get(review.path);
        assert.equal(row?.oid,review.oid);
        assert.deepEqual(row.reviewed,review.intervals);
        let last=0;
        for(const [start,end] of review.intervals){
            assert.ok(Number.isInteger(start)&&Number.isInteger(end)&&start>last&&end>=start&&end<=row.lines);
            last=end;
        }
        assert.ok(last>0);
        for(const key of ["responsibility","invariant","risk","test"])assert.ok(review[key]?.trim());
    }
    assert.equal(rows.filter(row=>row.reviewed.length).length,reviews.length);
    const total = rows.reduce((sum, row) => sum + (row.lines ?? 0), 0);
    const coverage = rows.map(row => row.reviewed.reduce(
        (n: number, [start, end]: [number, number]) => n + end - start + 1, 0));
    const checked = coverage.reduce((sum, n) => sum + n, 0);
    const full = rows.filter((row, i) => coverage[i] > 0 && coverage[i] === row.lines).length;
    const files = `${reviews.length} file (${full} completi, ${reviews.length - full} parziali)`;
    const percent = (100 * checked / total).toFixed(2).replace(".", ",");
    const lines = `${checked} righe su ${total} (${percent}%)`;
    t.diagnostic(`Revisione manuale al pin — ${files}, ${lines}`);
    for (const file of ["STATUS.md", "HANDOFF.md"]) {
        const audit = readFileSync(file, "utf8").split(/\r?\n/).find(line => line.startsWith("| 0 · Audit |"));
        assert.ok(audit?.includes(`${rows.length}/${rows.length}`)
            && audit.includes(files) && audit.includes(lines), `${file} — ${files}, ${lines}`);
    }
});

test("published counts distinguish executed module code, integration and formal acceptance", t => {
    const status = readFileSync("STATUS.md", "utf8");
    const handoff = readFileSync("HANDOFF.md", "utf8");
    const matrix = status.split(/\r?\n/).filter(line => /^\| M\d+ \|/.test(line))
        .map(line => line.split("|").map(cell => cell.trim()));
    assert.deepEqual(matrix.map(row => row[1]), Array.from({ length: 20 }, (_, i) => "M" + String(i + 1).padStart(2, "0")));
    let accepted = 0;
    let evidence = 0;
    for (const [, id, , state, link] of matrix) {
        assert.ok(["Sperimentale", "Accettato", "Da avviare"].includes(state!), id);
        if (state === "Da avviare") continue;
        const path = link?.match(/^\[[^\]]+\]\((tests\/[\w-]+\.test\.ts)\)$/)?.[1];
        assert.ok(path && readFileSync(path, "utf8").trim(), id + " — missing local evidence");
        evidence++;
        if (state === "Accettato") accepted++;
    }
    const fraction = (n: number, label: string) => `${n}/${matrix.length} ${label} (${100 * n / matrix.length}%)`;
    const summary = `**${fraction(evidence, "moduli con prove sperimentali")}**, **${fraction(accepted, "accettati")}**`;
    const report = JSON.parse(readFileSync("audit/module-execution.json", "utf8"));
    assert.match(report.commit, /^[a-f0-9]{40}$/);
    assert.equal(report.pass, report.tests);
    assert.ok(report.pass > 0);
    const suites = [...new Set(matrix.map(row => row[4]!.split("(")[1]!.split(")")[0]))].sort();
    assert.deepEqual(report.suites, suites);
    const spec = readFileSync("docs/bc2/04-architettura.md", "utf8").split(/\r?\n/).filter(l => /^\| M\d+ \|/.test(l));
    assert.deepEqual(spec.map(line => line.split("|")[1]!.trim()), matrix.map(row => row[1]));
    const files = spec.flatMap(line => {
        const [, id, , contract] = line.split("|");
        const [dir, names] = contract!.trim().split(";")[0]!.split("/");
        return names!.split(", ").map(name => [id!.trim(), "src/bc2/" + dir + "/" + name]);
    });
    assert.deepEqual(report.calls.map((r: { id: string; path: string }) => [r.id, r.path]), files);
    for (const row of report.calls) {
        assert.ok(row.name && Number.isSafeInteger(row.count) && row.count > 0 && suites.includes(row.suite));
        assert.ok(readFileSync(row.path, "utf8").trim(), row.path);
    }
    const phases = readFileSync("docs/bc2/17-roadmap.md", "utf8").split(/\r?\n/).filter(l => /^\| \d+ /.test(l));
    const progress = status.split(/\r?\n/).filter(line => /^\| \d+ · /.test(line));
    assert.deepEqual(progress.map(line => line.split(" ")[1]), phases.map(line => line.split(" ")[1]));
    const completed = progress.filter(line => line.split("|")[3]?.trim() === "Conclusa").length;
    const checkpoint = `**Esecuzione locale** a \`${report.commit.slice(0, 9)}\`. ${files.length}/${files.length} file principali, ${report.pass}/${report.tests} test in ${suites.length} suite.`;
    t.diagnostic(summary);
    t.diagnostic(checkpoint);
    for (const doc of [status, handoff]) {
        const current = doc.split(/\r?\n/).find(line => line.startsWith(checkpoint));
        assert.ok(current && current.includes(summary), checkpoint);
        assert.ok(current.includes(`Fasi concluse **${completed}/${phases.length}**`));
        assert.ok(!/^\*\*Circa \d+% del lavoro complessivo/m.test(doc));
    }
});
