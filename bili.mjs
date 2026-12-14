// Use the checked-out engine, including its client routing and consent checks.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const engine = fileURLToPath(new URL("./engine/dist/index.js", import.meta.url));
if (!existsSync(engine)) {
    console.error("Build the local engine first. From the repository root run npm run setup:engine");
    process.exitCode = 1;
} else {
    const result = spawnSync(process.execPath, [engine, ...process.argv.slice(2)], {
        env: { ...process.env, ACP_AUTO_UPDATE: "0" }, stdio: "inherit", shell: false,
    });
    process.exitCode = result.status ?? 1;
}
