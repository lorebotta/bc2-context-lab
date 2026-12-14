import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const text = (path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
export const components = [
    "kernel/LICENSE",
    "pi-subagents/LICENSE",
    "audit/third-party/exif-parser.LICENSE",
    "audit/third-party/seq-queue.LICENSE",
];
export function combined() {
    return components.map((path) => "==== " + path + " ====\n\n" + text(path)).join("\n\n");
}
function pack(path) {
    const [report] = JSON.parse(text(path));
    const paths = report.files.map((f) => f.path).sort();
    assert.equal(new Set(paths).size, report.entryCount);
    return { paths, dist: report.files.filter((f) => f.path.startsWith("dist/")) };
}
export function compare(before, after, intermediate) {
    const a = pack(before),
        b = pack(after),
        c = pack(intermediate);
    const pkg = JSON.parse(text("package.json"));
    const names = new Set(
        [
            pkg.main,
            ...Object.values(pkg.bin),
            ...Object.values(pkg.exports),
            ...pkg.pi.extensions,
            pkg.dsh.bundle.patch,
        ].map((p) => p.replace(/^\.\//, "")),
    );
    const distChanged = JSON.stringify(a.dist) !== JSON.stringify(b.dist);
    const notices = ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES"].map((path) => {
        assert.ok(b.paths.includes(path), path);
        return { path, lfBytes: Buffer.byteLength(text(path)), sha256: sha(text(path)) };
    });
    return {
        before: a.paths.length,
        after: b.paths.length,
        added: b.paths.filter((f) => !a.paths.includes(f)),
        removed: a.paths.filter((f) => !b.paths.includes(f)),
        intermediateAdded: c.paths.filter((f) => !a.paths.includes(f)),
        distChanged,
        distEntries: a.dist.length,
        entries: [...names].sort(),
        entriesMissing: [...names].filter((p) => !b.paths.includes(p)),
        privateFiles: b.paths.filter((f) => /^(?:audit|tmp|kernel|pi-subagents|docs\/bc2|tests|src)(?:\/|$)/.test(f)),
        notices,
    };
}
