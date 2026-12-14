// Standalone stress check. Each process owns its SQLite connection.
// The parent starts all writers against one fresh, temporary project.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { projectMemory } from "../src/project-memory.ts";

const clients = 4;
const writes = 32;
const note = (i: number, j: number) => `Synthetic project decision ${i} revision ${j}.`;
const script = fileURLToPath(import.meta.url);
const childID = Number(process.argv[2]);
if (Number.isInteger(childID) && childID >= 0 && childID < clients && process.send) {
    // Refuse to act as a writer outside the parent's disposable project.
    const expected = process.env.BC2_SYNTHETIC_HOME;
    assert.ok(expected && process.env.HOME === expected && process.env.USERPROFILE === expected);
    assert.equal(process.cwd(), join(expected, "project"));
    const start = createInterface({ input: process.stdin });
    process.send("ready");
    const [msg] = await once(start, "line");
    assert.equal(msg, "start");
    start.close();
    const writer = projectMemory(process.cwd(), true);
    try {
        let last = 0;
        for (let j = 0; j < writes; j++) {
            const saved = writer.remember(note(childID, j));
            assert.ok(!saved.duplicate && saved.revision > last);
            last = saved.revision;
            assert.ok(writer.list().length >= last);
        }
    } finally { writer.close(); }
    process.disconnect();
} else {
    assert.equal(process.argv.length, 2);
    const home = mkdtempSync(join(tmpdir(), "bc2-writers-"));
    const cwd = join(home, "project");
    mkdirSync(cwd);
    const env = { ...process.env, HOME: home, USERPROFILE: home, BC2_SYNTHETIC_HOME: home };
    const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    const children = Array.from({ length: clients }, (_, i) => {
        const guard = new URL("../engine/audit/preload-local.mjs", import.meta.url).href;
        const child = spawn(process.execPath, ["--import", guard, script, String(i)], {
            env, cwd, windowsHide: true, timeout: 30000, stdio: ["pipe", "ignore", "inherit", "ipc"],
        });
        const done = once(child, "close");
        const ready = Promise.race([once(child, "message").then(([m]) => m === "ready"), done.then(() => false)]);
        return { child, ready, done };
    });
    try {
        assert.ok((await Promise.all(children.map(c => c.ready))).every(Boolean));
        const start = performance.now();
        for (const { child } of children) child.stdin!.end("start\n");
        const exits = await Promise.all(children.map(c => c.done));
        assert.deepEqual(exits.map(([status]) => status), Array(clients).fill(0));
        process.env.HOME = process.env.USERPROFILE = home;
        const reader = projectMemory(cwd, false);
        try {
            const rows = reader.list();
            const expected = Array.from({ length: clients }, (_, i) => Array.from({ length: writes }, (_, j) => note(i, j))).flat();
            assert.deepEqual(rows.map(n => n.body).sort(), expected.sort());
            assert.equal(new Set(rows.map(n => n.id)).size, clients * writes);
            console.log(JSON.stringify({ node: process.version, clients, writes, recovered: rows.length, ms: Math.round(performance.now() - start) }));
        } finally { reader.close(); }
    } finally {
        for (const c of children) if (c.child.exitCode === null && c.child.signalCode === null) c.child.kill();
        await Promise.allSettled(children.map(c => c.done));
        for (const [k,v] of Object.entries(previous)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        const dir = join(home, ".bc2-context-lab");
        if (readdirSync(home).includes(".bc2-context-lab")) {
            for (const file of readdirSync(dir)) {
                if (/^[0-9a-f]{64}\.sqlite(?:-journal|-wal|-shm)?$/.test(file)) unlinkSync(join(dir, file));
            }
            rmdirSync(dir);
        }
        rmdirSync(cwd);
        rmdirSync(home);
    }
}
