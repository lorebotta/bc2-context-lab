import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { list } from "tar";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const gitBlob = (bytes) => createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
const name = "@earendil-works/pi-tui";
const root = "node_modules/" + name;
const lock = JSON.parse(readFileSync("package-lock.json", "utf8")).packages[root];
const { version, integrity, resolved, license } = lock;
const [metadataPath, archivePath] = process.argv.slice(2);
const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
assert.equal(metadata.name, name);
assert.equal(metadata.version, version);
assert.equal(version, "0.83.0");
assert.equal(metadata.license, license);
assert.equal(license, "MIT");
assert.equal(metadata.dist.integrity, integrity);
assert.equal(metadata.dist.tarball, resolved);
assert.equal(metadata.repository.url, "git+https://github.com/earendil-works/pi.git");
assert.equal(metadata.repository.directory, "packages/tui");
const gitHead = metadata.gitHead;
assert.equal(gitHead, "845d6ff1f6643aba440341cce877ce1c43ebbc39");
const manifestBlob = gitBlob(readFileSync(join(root, "package.json")));
const licenseBlob = gitBlob(readFileSync("audit/third-party/pi-tui-0.83.0.LICENSE"));
assert.equal(manifestBlob, "edecffc1b19b6a6c41e0cb98c4084ed2dbcbe14a");
assert.equal(licenseBlob, "b0a8e9b81083294360c69b4ec45d3d39a2b28197");

assert.equal(lstatSync(archivePath).size, 365653);
const archive = readFileSync(archivePath);
assert.equal("sha512-" + createHash("sha512").update(archive).digest("base64"), integrity);
const files = new Map();
let unpackedBytes = 0;
const parser = list({
    strict: true,
    noResume: true,
    onReadEntry(entry) {
        assert.equal(entry.type, "File");
        const [prefix, ...parts] = entry.path.split("/");
        assert.equal(prefix, "package");
        assert.ok(parts.length && parts.every((p) => /^[\w.-]+$/.test(p) && p !== "." && p !== ".."));
        const key = parts.join("/");
        assert.ok(!files.has(key) && files.size < 118);
        unpackedBytes += entry.size;
        assert.ok(unpackedBytes <= 1802523);
        const path = resolve(root, ...parts);
        assert.equal(realpathSync.native(path), path);
        assert.ok(lstatSync(path).isFile());
        const local = readFileSync(path);
        assert.equal(local.length, entry.size, key);
        const digest = createHash("sha256");
        entry.on("data", (chunk) => digest.update(chunk));
        entry.on("end", () => {
            const hash = digest.digest("hex");
            assert.equal(hash, sha(local), key);
            files.set(key, hash);
        });
        entry.resume();
    },
});
await new Promise((ok, fail) => {
    parser.once("error", fail);
    parser.once("end", ok);
    parser.end(archive);
});
assert.equal(unpackedBytes, metadata.dist.unpackedSize);
assert.equal(files.size, metadata.dist.fileCount);
const local = readdirSync(root, { recursive: true })
    .filter((p) => !lstatSync(join(root, p)).isDirectory())
    .map((p) => p.split(sep).join("/")).sort();
assert.deepEqual([...files.keys()].sort(), local);
const tree = sha(JSON.stringify(local.map((key) => [key, files.get(key)])));
const generator = sha(readFileSync(new URL(import.meta.url), "utf8").replaceAll("\r\n", "\n"));
console.log(JSON.stringify({
    name, version, license, resolved, integrity, gitHead, manifestBlob, licenseBlob,
    matches: files.size, unpackedBytes, tree, generator,
}, null, 2));
