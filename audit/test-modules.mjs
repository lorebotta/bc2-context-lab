import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../engine/", import.meta.url));
const { suites } = JSON.parse(readFileSync(join(cwd, "audit/module-execution.json"), "utf8"));
if (!existsSync(join(cwd, "dist/index.js")) || !existsSync(join(cwd, "node_modules/tsx"))) {
    console.error("Run npm run setup:engine from the repository root first.");
    process.exit(1);
}
const temp = mkdtempSync(join(tmpdir(), "bc2-modules-"));
const profiles = join(temp, "profiles");
const log = join(temp, "tests.log");
const preload = ["--import", "./audit/preload-local.mjs", "--import", "./tests/preload-test-env.mjs"];
function run(label, args, extra = {}) {
    console.log("Checking " + label + " …");
    const result = spawnSync(process.execPath, [...preload, ...args], {
        cwd, encoding: "utf8", timeout: 600_000, maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, FORCE_COLOR: undefined, NO_COLOR: "1", NODE_V8_COVERAGE: undefined, ...extra },
    });
    if (result.status !== 0) {
        console.error(result.stdout, result.stderr, result.error?.message ?? "");
        throw new Error(label + " failed. Keep the diagnostics private.");
    }
    return result.stdout;
}

try {
    mkdirSync(profiles);
    run("compiled host API", ["audit/host-roundtrip.mjs"]);
    // Keep the durable index fixture free of competing worker processes.
    const output = run("16 engine suites", ["--import", "tsx", "--test", "--test-reporter=spec",
        "--test-concurrency=1", "--test-timeout=90000", ...suites], { NODE_V8_COVERAGE: profiles });
    writeFileSync(log, output);
    const report = JSON.parse(run("V8 function calls", ["audit/module-execution.mjs", profiles, log]));
    const ids = [...new Set(report.calls.map(call => call.id))];
    console.log("BC2 | " + (report.commit ?? "unversioned or edited") + " | " + report.platform + " " + process.arch + " | Node " + report.node);
    console.log("Host API OK | " + report.pass + "/" + report.tests + " tests | " + report.calls.length + " functions observed");
    console.log(ids.join(" ") + " | experimental coverage only");
    console.log("https://github.com/lorebotta/bc2-context-lab/issues/new?template=modules.md");
} finally {
    rmSync(temp, { recursive: true, force: true });
}
