// Only for launcher tests with simulated children. Real CLI tests need their
// own process cleanup and must not run with this diagnostic preload.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

if (process.env.NODE_TEST_CONTEXT) {
    let attempts = 0;
    const kill = process.kill.bind(process);
    const spawnSync = childProcess.spawnSync;
    function deny() {
        attempts++;
        throw Object.assign(new Error("No OS signals from simulated children"), { code: "ESRCH" });
    }

    // Allow existence checks. Intercept both launcher cleanup paths before
    // they reach the OS and fail the suite even if cleanup catches the error.
    process.kill = (pid, signal) => signal === 0 ? kill(pid, signal) : deny();
    childProcess.spawnSync = (command, ...args) =>
        /(?:^|[\\/])(?:taskkill|kill)(?:\.exe)?$/i.test(command) ? deny() : spawnSync(command, ...args);
    syncBuiltinESMExports();
    process.on("exit", () => {
        console.error("FAKE_CHILD_ATTEMPTS", attempts);
        if (attempts) process.exitCode = 1;
    });
}
