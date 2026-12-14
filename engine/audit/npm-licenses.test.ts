import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

test("all pinned npm locks account for dependencies, links, license declarations and integrity gaps", () => {
    const report = JSON.parse(readFileSync("audit/npm-licenses.json", "utf8"));
    assert.equal(report.pin, "935d3ae3255da49070e7916de7e779a2847b4fe7");
    const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
    const locks = git("ls-tree", "-r", "--name-only", report.pin)
        .split("\n")
        .filter((name) => /(^|\/)package-lock\.json$/.test(name));
    assert.deepEqual(Object.keys(report.locks), locks);
    for (const file of locks) {
        const section = report.locks[file];
        assert.equal(section.oid, git("rev-parse", report.pin + ":" + file).trim());
        const packages = JSON.parse(git("show", report.pin + ":" + file)).packages;
        const covered: string[] = Object.values<string[]>(section.declarations)
            .flat()
            .concat(section.links, section.unclassified);
        assert.deepEqual(covered.sort(), Object.keys(packages).filter(Boolean).sort());
        for (const [license, paths] of Object.entries<string[]>(section.declarations))
            for (const path of paths) assert.equal(packages[path].license, license);
        assert.deepEqual(
            section.missingIntegrity,
            Object.keys(packages).filter(
                (p) => p.includes("node_modules/") && !packages[p].link && !packages[p].integrity,
            ),
        );
        for (const p of section.unclassified) {
            assert.equal(file, "package-lock.json");
            const evidence = report.observed[p];
            assert.equal(packages[p].version, evidence.version);
            assert.equal(evidence.license, "MIT");
            const bytes = readFileSync("audit/third-party/" + evidence.file);
            assert.equal(createHash("sha256").update(bytes).digest("hex"), evidence.sha256);
        }
    }
});
