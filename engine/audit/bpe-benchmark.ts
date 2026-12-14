// Isolate synchronous counter cost. Run in its own Node process.
import { readFileSync } from "node:fs";
import { cpus } from "node:os";
import { strict as assert } from "node:assert";
import { createByteBpeCounter } from "../src/bc2/cognitive/byte-bpe.ts";
const fixture = (name: string) => readFileSync(new URL("../tests/fixtures/bc2-bpe/" + name, import.meta.url), "utf8");
const { sha256 } = JSON.parse(fixture("counts.json"));
const count = createByteBpeCounter({
    artifact: fixture("tokenizer.json"),
    sha256,
    revision: "fixture",
    render: (x) => x,
});
const samples = [];
for (const [unit, tokens] of [
    ["a", 0.5],
    ["z", 1],
    ['{"field":true,"id":1234}', 10],
] as const) {
    for (const n of [10000, 100000, 1000000]) {
        const reps = Math.floor(n / unit.length);
        const text = unit.repeat(reps);
        const wallMs: number[] = [];
        const cpuMs: number[] = [];
        for (let i = 0; i < 6; i++) {
            await new Promise((resolve) => setImmediate(resolve));
            const usage = process.cpuUsage();
            const start = performance.now();
            const got = count(text);
            wallMs.push(performance.now() - start);
            const delta = process.cpuUsage(usage);
            cpuMs.push((delta.user + delta.system) / 1000);
            assert.equal(got?.upper, reps * tokens);
        }
        const sorted = wallMs.slice(1).sort((a, b) => a - b);
        samples.push({
            family: unit.length === 1 ? unit : "json",
            bytes: text.length,
            tokens: reps * tokens,
            wallMs,
            cpuMs,
            warmP50: sorted[2],
            warmMax: sorted[4],
            maxRSSKiB: process.resourceUsage().maxRSS,
        });
    }
}
process.stdout.write(
    JSON.stringify(
        {
            node: process.version,
            cpu: cpus()[0]?.model,
            arch: process.arch,
            platform: process.platform,
            sha256,
            samples,
        },
        null,
        2,
    ) + "\n",
);
