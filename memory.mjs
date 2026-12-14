import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { projectMemory } from "./src/project-memory.ts";
import { clientCommand, nativeCodex } from "./prova-bc2.mjs";

function usage() {
    console.error("node memory.mjs codex|claude|config|--stdio [--project ABSOLUTE_DIRECTORY] [--write] [--analyze-notes]");
    console.error("node memory.mjs codex|claude --compress [--project ABSOLUTE_DIRECTORY] [--write] [--analyze-notes] [-- CLIENT_ARGS...]");
    console.error("node memory.mjs list|status|remember [--project ABSOLUTE_DIRECTORY]");
    console.error("node memory.mjs forget|replace ID --confirm [--project ABSOLUTE_DIRECTORY]");
    process.exitCode = 2;
}

function combinedClient(command, bin, flags, extra, cwd) {
    if (process.env.BILI_LAUNCHER_PLUGIN === "0" ||
        (command === "codex" && process.env.BILI_LAUNCHER_DIRECT === "1")) {
        console.error("--compress requires the native MCP integration and a routed client. Check the BILI_LAUNCHER_PLUGIN and BILI_LAUNCHER_DIRECT settings.");
        process.exitCode = 2;
        return;
    }
    const engine = fileURLToPath(new URL("./engine/dist/index.js", import.meta.url));
    if (!existsSync(engine)) {
        console.error("Build this checkout with npm run setup:engine before using --compress.");
        process.exitCode = 1;
        return;
    }
    // Let each client route both tool sets through its native MCP client.
    // Do not put JSON/TOML arguments through a Windows cmd shim.
    const env = { ...process.env, ACP_AUTO_UPDATE: "0", BILI_LAUNCHER_PLUGIN: "1" };
    if (process.platform === "win32") {
        if (command === "codex") {
            flags.shift(); // codex.js is only needed by the direct Node launcher.
            bin = nativeCodex();
        }
        env.BILI_CLIENT_BIN ||= bin;
        if (!isAbsolute(env.BILI_CLIENT_BIN) || !env.BILI_CLIENT_BIN.toLowerCase().endsWith(".exe") ||
            !existsSync(env.BILI_CLIENT_BIN)) {
            console.error("Set BILI_CLIENT_BIN to the absolute path of the installed client .exe.");
            process.exitCode = 1;
            return;
        }
    }
    console.error("Starting the compression engine. The local proxy may store conversations and make billable requests.");
    const result = spawnSync(process.execPath, [engine, command, "--", ...flags, ...extra], {
        cwd, env, stdio: "inherit", shell: false,
    });
    process.exitCode = result.status ?? 1;
}

async function main([command, ...args]) {
    const split = args.indexOf("--");
    const extra = split < 0 ? [] : args.splice(split).slice(1);
    const compress = args.indexOf("--compress");
    if (compress >= 0) {
        if (command !== "claude" && command !== "codex") return usage();
        args.splice(compress, 1);
    } else if (split >= 0) return usage();
    const position = args.indexOf("--project");
    let cwd = process.cwd();
    if (position !== -1) {
        const path = args[position + 1];
        if (!path || !isAbsolute(path)) return usage();
        cwd = realpathSync.native(path);
        args.splice(position, 2);
    }
    const analysis = args.indexOf("--analyze-notes");
    if (analysis >= 0) {
        if (!["codex", "claude", "config", "--stdio"].includes(command)) return usage();
        args.splice(analysis, 1);
    }
    const analyzeNotes = analysis >= 0;
    const write = args.length === 1 && args[0] === "--write";
    const confirmed = (command === "forget" || command === "replace") && args.length === 2 &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(args[0]) && args[1] === "--confirm";
    if (!confirmed && (args.length && !write || !["codex", "claude", "config", "--stdio", "list", "status", "remember"].includes(command) ||
        write && ["list", "status", "remember"].includes(command))) return usage();
    if (command === "config") {
        const server = { command: process.execPath, args: [fileURLToPath(import.meta.url), "--stdio", "--project", cwd,
            ...(write ? ["--write"] : []), ...(analyzeNotes ? ["--analyze-notes"] : [])] };
        console.log(JSON.stringify({ mcpServers: { bc2_memory: server } }, null, 2));
        return;
    }
    if (command === "codex" || command === "claude") {
        const [bin, flags] = clientCommand(command, { cwd, write, analyzeNotes });
        if (compress < 0 && process.platform === "win32" && (!process.env.APPDATA || !existsSync(command === "codex" ? flags[0] : bin)))
            throw new Error();
        console.error("Billion Context 2.0 · " + (write ? "Project memory: read and append" : "Project memory: read only"));
        if (analyzeNotes) console.error("bc2_analyze enabled for local literal searches and note counts.");
        console.error("Your client may send retrieved text to its provider. Normal account charges apply.");
        if (compress >= 0) return combinedClient(command, bin, flags, extra, cwd);
        const result = spawnSync(bin, flags, { cwd, stdio: "inherit", shell: false });
        if (result.error) throw new Error();
        process.exitCode = result.status ?? 1;
        return;
    }
    const prompt = command === "remember" || command === "replace";
    if (prompt && !process.stdin.isTTY) {
        console.error("Use an interactive terminal to enter the note.");
        process.exitCode = 1;
        return;
    }
    const store = projectMemory(cwd, write || confirmed || command === "remember", analyzeNotes);
    try {
        if (command === "--stdio") await store.connect().serve(process.stdin, process.stdout);
        else if (prompt) {
            const input = createInterface({ input: process.stdin, output: process.stdout });
            try {
                const replace = command === "replace";
                const text = await input.question(replace ? "Replacement note, no sensitive data > " : "One project note, no sensitive data > ");
                console.log(JSON.stringify(replace ? store.replace(args[0], text) : store.remember(text)));
            } finally { input.close(); }
        } else if (command === "forget") {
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
} catch (error) {
    if (error instanceof Error && error.message === "DUPLICATE_NOTE")
        console.error("Another note already contains this text. Both notes are unchanged.");
    else if (error?.code === "SOURCE_GONE")
        console.error("Note not found. Check the project and run list to get the current ID.");
    else if (error?.code === "BUDGET_EXCEEDED")
        console.error("Check the note size and project capacity.");
    else console.error("BC2 unavailable. Check client installation, project, permissions and database integrity.");
    process.exitCode = 1;
}
