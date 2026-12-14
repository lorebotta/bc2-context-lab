import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { projectMemory } from "./src/project-memory.ts";
import { clientCommand } from "./prova-bc2.mjs";

function usage() {
    console.error("node memory.mjs codex|claude|config|--stdio [--project ABSOLUTE_DIRECTORY] [--write]");
    console.error("node memory.mjs list|status|remember [--project ABSOLUTE_DIRECTORY]");
    console.error("node memory.mjs forget ID --confirm [--project ABSOLUTE_DIRECTORY]");
    process.exitCode = 2;
}

async function main([command, ...args]) {
    const position = args.indexOf("--project");
    let cwd = process.cwd();
    if (position !== -1) {
        const path = args[position + 1];
        if (!path || !isAbsolute(path)) return usage();
        cwd = realpathSync.native(path);
        args.splice(position, 2);
    }
    const write = args.length === 1 && args[0] === "--write";
    const remove = command === "forget" && args.length === 2 && /^[a-f0-9-]{36}$/.test(args[0]) && args[1] === "--confirm";
    if (!remove && (args.length && !write || !["codex", "claude", "config", "--stdio", "list", "status", "remember"].includes(command) ||
        write && ["list", "status", "remember"].includes(command))) return usage();
    if (command === "config") {
        const server = { command: process.execPath, args: [fileURLToPath(import.meta.url), "--stdio", "--project", cwd,
            ...(write ? ["--write"] : [])] };
        console.log(JSON.stringify({ mcpServers: { bc2_memory: server } }, null, 2));
        return;
    }
    if (command === "codex" || command === "claude") {
        const [bin, flags] = clientCommand(command, { cwd, write });
        if (process.platform === "win32" && (!process.env.APPDATA || !existsSync(command === "codex" ? flags[0] : bin)))
            throw new Error();
        console.log("Billion Context 2.0 · " + (write ? "Project memory: read and append" : "Project memory: read only"));
        console.log("Your client may send retrieved text to its provider. Normal account charges apply.");
        const result = spawnSync(bin, flags, { cwd, stdio: "inherit", shell: false });
        if (result.error) throw new Error();
        process.exitCode = result.status ?? 1;
        return;
    }
    const store = projectMemory(cwd, write || remove || command === "remember");
    try {
        if (command === "--stdio") await store.connect().serve(process.stdin, process.stdout);
        else if (command === "remember") {
            if (!process.stdin.isTTY) throw new Error();
            const input = createInterface({ input: process.stdin, output: process.stdout });
            try {
                const text = await input.question("One project note, no sensitive data > ");
                console.log(JSON.stringify(store.remember(text)));
            } finally { input.close(); }
        } else if (remove) {
            store.forget(args[0]);
            console.log("Removed from this project. Client histories and backups are separate.");
        } else {
            const notes = store.list();
            console.log(command === "list" ? JSON.stringify(notes, null, 2) : JSON.stringify({ notes: notes.length }));
        }
    } finally { store.close(); }
}
try {
    await main(process.argv.slice(2));
} catch {
    console.error("BC2 unavailable. Check client installation, project, permissions and database integrity.");
    process.exitCode = 1;
}
