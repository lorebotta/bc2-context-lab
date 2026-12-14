import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

const text = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
const gitBlob = (value: string) =>
    createHash("sha1").update("blob " + Buffer.byteLength(value) + "\0").update(value).digest("hex");

test("the supplemental Pi TUI notice matches the exact source license at the npm gitHead", () => {
    const license = text("audit/third-party/pi-tui-0.83.0.LICENSE");
    assert.equal(gitBlob(license), "b0a8e9b81083294360c69b4ec45d3d39a2b28197");
    const source = "https://github.com/earendil-works/pi/blob/845d6ff1f6643aba440341cce877ce1c43ebbc39/LICENSE";
    const note = "\n==== @earendil-works/pi-tui 0.83.0 / repository LICENSE ====\n" + source + "\n\n" + license + "\n";
    const output = text("THIRD_PARTY_NOTICES");
    assert.ok(output.endsWith(note));
    const previous = JSON.parse(text("audit/bundle-notices.json"));
    assert.equal(createHash("sha256").update(output.slice(0, -note.length)).digest("hex"), previous.sha256);
});

test("Pi TUI archive evidence identifies the root package, its lock and all compared files", () => {
    const receipt = JSON.parse(text("audit/pi-tui.json"));
    const path = "node_modules/@earendil-works/pi-tui";
    const pkg = JSON.parse(text("package-lock.json")).packages[path];
    assert.equal(receipt.name, "@earendil-works/pi-tui");
    assert.equal(receipt.version, "0.83.0");
    for (const key of ["integrity", "version", "license", "resolved"]) assert.equal(receipt[key], pkg[key]);
    assert.equal(receipt.gitHead, "845d6ff1f6643aba440341cce877ce1c43ebbc39");
    assert.equal(receipt.manifestBlob, "edecffc1b19b6a6c41e0cb98c4084ed2dbcbe14a");
    assert.equal(receipt.licenseBlob, gitBlob(text("audit/third-party/pi-tui-0.83.0.LICENSE")));
    assert.equal(receipt.matches, 118);
    assert.equal(receipt.unpackedBytes, 1802523);
    assert.equal(receipt.tree, "73ea16d0475f6d8ca744f0e065320ac89d2daf4ff8ccc3164f3021344e88291d");
    assert.equal(receipt.generator, createHash("sha256").update(text("audit/pi-tui.mjs")).digest("hex"));
    const inputs = JSON.parse(text("audit/bundle-inputs.json")).inputs;
    assert.deepEqual(inputs.filter((r: { path: string }) => r.path === path).map((r: { integrity: string }) => r.integrity), [receipt.integrity]);
});
