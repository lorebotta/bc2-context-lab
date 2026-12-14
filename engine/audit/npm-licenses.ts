import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { strict as assert } from "node:assert";

const pin = "935d3ae3255da49070e7916de7e779a2847b4fe7";
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
const files = git("ls-tree", "-r", "--name-only", pin)
    .split("\n")
    .filter((name) => /(^|\/)package-lock\.json$/.test(name));
type Entry = { version?: string; license?: string; link?: boolean; integrity?: string };
const locks: Record<string, unknown> = {};
for (const file of files) {
    const oid = git("rev-parse", pin + ":" + file).trim();
    const { packages, lockfileVersion } = JSON.parse(git("cat-file", "blob", oid));
    assert.equal(lockfileVersion, 3);
    const declarations: Record<string, string[]> = Object.create(null);
    const links: string[] = [],
        unclassified: string[] = [],
        missingIntegrity: string[] = [];
    for (const [path, p] of Object.entries<Entry>(packages)) {
        if (!path) continue;
        if (p.link) {
            links.push(path);
            continue;
        }
        if (path.includes("node_modules/") && !p.integrity) missingIntegrity.push(path);
        if (p.license) (declarations[p.license] ??= []).push(path);
        else unclassified.push(path);
    }
    locks[file] = {
        oid,
        rootLicense: packages[""].license ?? null,
        links,
        unclassified,
        missingIntegrity,
        declarations,
    };
    console.log(
        file,
        Object.keys(packages).length - 1,
        "entries",
        unclassified.length,
        "without license",
        missingIntegrity.length,
        "missing integrity",
    );
}
const observed: Record<string, unknown> = {};
mkdirSync("audit/third-party", { recursive: true });
for (const [name, version, source, sha256] of [
    ["exif-parser", "0.1.12", "LICENSE.md", "3c58bdcad5b1313456b7cf639574708a84a80ee6bddf1a26f0c5fc4d7ab1830b"],
    ["seq-queue", "0.0.5", "LICENSE", "dcba4e24de35d4e5f0d9e14804f925babe6d670afc2989eb650eb1aec4e43dd1"],
]) {
    const path = "node_modules/" + name;
    const manifest = JSON.parse(readFileSync(path + "/package.json", "utf8"));
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, version);
    const bytes = readFileSync(path + "/" + source);
    assert.equal(
        createHash("sha256").update(bytes).digest("hex"),
        sha256,
        "License changed, review before regenerating",
    );
    const file = name + ".LICENSE";
    writeFileSync("audit/third-party/" + file, bytes);
    observed[path] = { file, version, source, license: "MIT", sha256 };
}
writeFileSync("audit/npm-licenses.json", JSON.stringify({ pin, locks, observed }, null, 2) + "\n");
