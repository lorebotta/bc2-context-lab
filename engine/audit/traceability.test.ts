import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import test from "node:test";

const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } }).trim();

test("each P0 requirement points to a real local revision and its test or explicit missing evidence", () => {
    const md = readFileSync("docs/bc2/19-tracciabilita.md", "utf8");
    const rows = md.split(/\r?\n/).filter((line) => /^\| R0[1-6] \|/.test(line));
    assert.deepEqual(rows.map((line) => line.split("|")[1].trim()), ["R01", "R02", "R03", "R04", "R05", "R06"]);
    for (const row of rows) {
        const [, req, status, commit, file, evidence, gap] = row.split("|").map((s) => s.trim());
        assert.ok(gap.length >= 15 && evidence.length >= 15, req);
        if (status === "non eseguito") {
            assert.equal(commit, "—");
            assert.equal(file, "—");
            continue;
        }
        assert.equal(status, "parziale");
        assert.match(commit, /^[0-9a-f]{9,40}$/);
        assert.match(file, /^(?:tests|audit)\/[a-zA-Z0-9._/-]+\.test\.ts$/);
        const oid = git("rev-parse", "--verify", commit + "^{commit}");
        git("merge-base", "--is-ancestor", oid, "HEAD");
        assert.equal(git("cat-file", "-t", oid + ":" + file), "blob");
    }
});

test("STATUS enumerates every BC2 module once and links each experimental result to a tracked test", () => {
    const rows = (path: string) => readFileSync(path, "utf8").split(/\r?\n/).filter((line) => /^\| M\d\d \|/.test(line));
    const spec = rows("docs/bc2/04-architettura.md");
    const status = rows("STATUS.md");
    const ids = (lines: string[]) => lines.map(line => line.split("|")[1].trim());
    assert.equal(new Set(ids(spec)).size, 20);
    assert.deepEqual(ids(status), ids(spec));
    const summary = readFileSync("STATUS.md", "utf8").split("## Stato dei 20 moduli")[0];
    const count = (state: string) => status.filter((row) => row.split("|")[3].trim() === state).length;
    assert.ok(summary.includes(count("Sperimentale") + "/" + status.length + " moduli con prove sperimentali"));
    assert.ok(summary.includes(count("Accettato") + "/" + status.length + " accettati"));
    for (const row of status) {
        const [, id, title, state, link, gap] = row.split("|").map((s) => s.trim());
        assert.ok(title.length && gap.length >= 12, id);
        if (state === "Da sviluppare") {
            assert.equal(link, "—");
            continue;
        }
        assert.ok(["Sperimentale", "Accettato"].includes(state), id);
        const path = link.match(/^\[[^\]]+\]\((tests\/[a-zA-Z0-9._/-]+\.test\.ts)\)$/)?.[1];
        assert.ok(path, id);
        assert.equal(git("ls-files", "--", path), path);
    }
});
