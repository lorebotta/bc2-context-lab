// Use only a fresh local npm dry-run JSON from the trusted checkout. Copy
// the listed bytes into a temporary consumer, without npm install or scripts.
import {
    readFileSync,
    writeFileSync,
    realpathSync,
    mkdtempSync,
    lstatSync,
    rmSync,
    mkdirSync,
    existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
const sha = (x) => createHash("sha256").update(x).digest("hex");
const text = (f) => readFileSync(f, "utf8").replaceAll("\r\n", "\n");
const [manifest] = JSON.parse(text(process.argv[2]));
const root = realpathSync(".");
const temp = realpathSync(tmpdir());
const folder = mkdtempSync(join(temp, "bc2-consumer-"));
const pkg = join(folder, "node_modules", "billion-context");
try {
    assert.equal(manifest.name, "billion-context");
    assert.equal(manifest.files.length, manifest.entryCount);
    for (const { path, size } of manifest.files) {
        assert.ok(
            path.split("/").every((p) => /^[\p{L}\d_.-]+$/u.test(p) && p !== "." && p !== ".." && p !== "node_modules"),
        );
        const from = join(root, path);
        assert.equal(realpathSync.native(from), from);
        const item = lstatSync(from);
        assert.ok(item.isFile() && item.nlink === 1);
        const bytes = readFileSync(from);
        assert.equal(bytes.length, size, path);
        const target = join(pkg, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, bytes, { flag: "wx" });
    }
    for (let dir = temp; ; dir = dirname(dir)) {
        assert.ok(!existsSync(join(dir, "node_modules")));
        if (dir === dirname(dir)) break;
    }
    const preload = new URL("./preload-local.mjs", import.meta.url).href;
    const source = text("audit/host-roundtrip.mjs");
    const example = source.replace('"../dist/index.js"', '"billion-context/bc2"');
    assert.notEqual(source, example);
    const run = (file, body) => {
        writeFileSync(join(folder, file), body, { flag: "wx" });
        const p = spawnSync(
            process.execPath,
            ["--no-global-search-paths", "--import", preload, file, "definitely-not-a-command"],
            {
                cwd: folder,
                timeout: 15000,
                encoding: "utf8",
                env: {
                    SystemRoot: process.env.SystemRoot,
                    HOME: folder,
                    USERPROFILE: folder,
                    TEMP: folder,
                    TMP: folder,
                    APPDATA: folder,
                    LOCALAPPDATA: folder,
                },
            },
        );
        assert.equal(p.status, 0, p.stderr);
        assert.doesNotMatch(p.stderr, /bili:|port 8787|unknown command/i);
        return JSON.parse(p.stdout);
    };
    const { source: actual, ...outcome } = run("example.mjs", example);
    assert.equal(actual, sha(example));
    const lookup = run(
        "lookup.mjs",
        [
            'import * as host from "billion-context/bc2";',
            'import {fileURLToPath} from "node:url";',
            'import {relative,resolve,sep} from "node:path";',
            'const path = name=>relative(resolve("node_modules/billion-context"),fileURLToPath(import.meta.resolve(name))).split(sep).join("/");',
            'console.log(JSON.stringify({entry:path("billion-context/bc2"),plugin:path("billion-context"),api:Object.keys(host).sort()}))',
        ].join("\n"),
    );
    const data = {
        generator: sha(text(new URL(import.meta.url))),
        package: sha(text("package.json")),
        node: process.version,
        sample: sha(source),
        packed: manifest.files.length,
        installedDependencies: 0,
        ...lookup,
        outcome,
    };
    console.log(JSON.stringify(data));
} finally {
    assert.equal(realpathSync(folder), folder);
    assert.equal(dirname(folder), temp);
    assert.match(basename(folder), /^bc2-consumer-[a-zA-Z0-9]{6}$/);
    rmSync(folder, { recursive: true });
}
