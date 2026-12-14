// Audit-only single-flight child. Reuse an immutable matrix for two calls.
// The inherited anonymous pipes are private to the spawned process pair.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { cpus } from "node:os";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { dataset, lookup, queries } from "./literal-fixture.ts";

const binary = resolve(
    "tmp/literal-03b9e85d1/release/bc2-literal-audit" + (process.platform === "win32" ? ".exe" : ""),
);
const clock = () => Number(process.hrtime.bigint() / 1000n);
function size(value: number) {
    const buf = Buffer.alloc(4);
    buf.writeUInt32LE(value);
    return buf;
}
const command = Buffer.concat([
    Buffer.of(queries.length),
    ...queries.flatMap((q) => [size(Buffer.byteLength(q)), Buffer.from(q)]),
]);
function launch() {
    const child = spawn(binary, [], {
        windowsHide: true,
        env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
        stdio: "pipe",
    });
    const finished = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve(code));
    });
    void finished.catch(() => {});
    const timer = setTimeout(() => child.kill(), 10000);
    child.once("close", () => clearTimeout(timer));
    child.stdin.on("error", () => child.kill());
    child.stderr.resume();
    const chunks = child.stdout[Symbol.asyncIterator]();
    let buffer = Buffer.alloc(0);
    async function read(n: number) {
        while (buffer.length < n) {
            const part = await chunks.next();
            if (part.done || part.value.length > 4096) throw Error("INVALID_RESPONSE");
            buffer = Buffer.concat([buffer, part.value]);
        }
        const result = buffer.subarray(0, n);
        buffer = buffer.subarray(n);
        return result;
    }
    async function batch() {
        child.stdin.write(command);
        assert.equal((await read(1))[0], queries.length);
        const ids = [];
        for (const _ of queries) {
            const n = (await read(1))[0];
            assert.ok(n <= 50);
            const bytes = await read(n * 4);
            ids.push(Array.from({ length: n }, (_, i) => bytes.readUInt32LE(4 * i)));
        }
        return ids;
    }
    return { child, finished, read, batch };
}

async function native(data: Buffer) {
    const nonce = randomBytes(16);
    const header = Buffer.concat([Buffer.from("BC21"), nonce, size(data.length)]);
    const start = clock();
    const { child, finished, read, batch } = launch();
    try {
        child.stdin.write(header);
        // Wait for the child to consume the one bounded frame before sending a query.
        child.stdin.write(data);
        assert.deepEqual(await read(16), nonce);
        const startupUs = clock() - start;
        const cold = { ids: await batch(), us: clock() - start };
        const t = clock();
        const warm = { ids: await batch(), us: clock() - t };
        child.stdin.end(Buffer.of(0));
        assert.equal(await finished, 0);
        return { cold, warm, startupUs };
    } finally {
        if (child.exitCode === null) child.kill();
        await finished;
    }
}

function direct(data: Buffer) {
    function measure() {
        const start = clock();
        return { ids: lookup(data), us: clock() - start };
    }
    return { cold: measure(), warm: measure() };
}

async function compare(n: number) {
    const data = dataset(n);
    const pairs = [];
    for (let i = 0; i < 6; i++) {
        const first = i % 2 ? "rust" : "ts";
        const a = first === "ts" ? direct(data) : undefined;
        const { cold, warm, startupUs } = await native(data);
        const ts = a ?? direct(data);
        assert.deepEqual(cold.ids, ts.cold.ids);
        assert.deepEqual(warm.ids, ts.warm.ids);
        pairs.push({ first, startupUs, ts, rust: { cold, warm } });
    }
    return { n, pairs };
}

const abort = launch();
abort.child.stdin.write(Buffer.from("BC21"));
assert.ok(abort.child.kill());
assert.notEqual(await abort.finished, 0);
const runs = [];
for (const n of [10000, 100000, 1000000]) runs.push(await compare(n));
const hash = (v: Buffer | string) => createHash("sha256").update(v).digest("hex");
const checksums = Object.fromEntries(
    [
        "audit/literal-fixture.ts",
        "audit/literal-rust.ts",
        "audit/literal-rust/src/main.rs",
        "audit/literal-rust/Cargo.toml",
        "audit/literal-rust/Cargo.lock",
    ].map((path) => [path, hash(readFileSync(path, "utf8").replaceAll("\r\n", "\n"))]),
);
const rust = execFileSync("rustc", ["--version"], { encoding: "utf8" }).trim();
writeFileSync(
    "audit/literal-rust.json",
    JSON.stringify({
        checksums,
        executable: hash(readFileSync(binary)),
        node: process.version,
        rust,
        cpu: cpus()[0]?.model,
        platform: process.platform,
        cancelled: true,
        runs,
    }) + "\n",
);
