import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpus } from "node:os";
import { readFileSync } from "node:fs";
import { connect, isolatedProject } from "./project-fixture.ts";

const digest = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
function sample(i: number) {
  const prefix = "Giornale" + i + " decisione progetto " + i + " ";
  const free = 4096 - Buffer.byteLength(prefix);
  return prefix + "無".repeat(Math.floor(free / 3)) + ".".repeat(free % 3);
}
const p = isolatedProject();
const seed = 41;
const raw: { op: string; us: number; rss: number }[] = [];
const start = process.cpuUsage();
const hash = createHash("sha256");
function timed(op: string, t: number) {
  raw.push({ op, us: Math.round(1000 * (performance.now() - t)), rss: process.memoryUsage.rss() });
}
try {
  for (let i = 0; i < 512; i++) {
    const text = sample(i);
    hash.update(text);
    const t = performance.now();
    p.writer.remember(text);
    timed("append", t);
  }
  assert.throws(() => p.writer.remember("outside"), /BUDGET_EXCEEDED/);
  assert.ok(p.writer.remember(sample(511)).duplicate);
  for (let round = 0; round < 5; round++) {
    const store = p.reader(),
      client = await connect(store);
    try {
      for (let step = 0; step < 5; step++) {
        const i = (seed + round * 101 + step * 17) % 512;
        const query = "Giornale" + i;
        const expected = sample(i);
        let t = performance.now();
        const hits = await client.call("bc2_search", { query });
        timed(step ? "search" : "firstSearch", t);
        assert.ok(hits.ok, hits.code);
        assert.equal(hits.value.length, 1);
        const [{ ref, revision, sha256 }] = hits.value;
        assert.equal(sha256, digest(expected));
        assert.equal(revision, 512);
        t = performance.now();
        const page = await client.call("bc2_load", { ref, revision });
        timed("load", t);
        assert.ok(page.ok, page.code);
        assert.ok(page.value.text === expected);
        t = performance.now();
        const pack = await client.call("bc2_pack", { query, maxTokens: 8192 });
        timed("pack", t);
        assert.ok(pack.ok, pack.code);
        const excerpt = JSON.parse(pack.value.json).evidence[0];
        assert.equal(excerpt.ref, ref);
        assert.ok(excerpt.text.includes(query));
        const bytes = Buffer.from(expected).subarray(excerpt.startByte, excerpt.endByte);
        assert.equal(excerpt.sha256, digest(bytes));
        assert.ok(bytes.equals(Buffer.from(excerpt.text)));
        assert.equal(Buffer.byteLength(pack.value.json), pack.value.tokens.upper);
      }
    } finally {
      client.close();
      store.close();
    }
  }
  const stats = Object.fromEntries(
    [...new Set(raw.map((r) => r.op))].map((op) => {
      const times = raw
        .filter((r) => r.op === op)
        .map((r) => r.us)
        .sort((a, b) => a - b);
      const q = (p: number) => times[Math.ceil(p * times.length) - 1];
      return [op, { n: times.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: q(1) }];
    }),
  );
  console.log(
    JSON.stringify({
      source: digest(readFileSync(new URL("../src/project-memory.ts", import.meta.url))),
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu: cpus()[0].model,
      seed,
      bytes: 512 * 4096,
      corpus: hash.digest("hex"),
      parallel: 1,
      provider: "none",
      cpuUs: process.cpuUsage(start),
      peakRss: process.resourceUsage().maxRSS * 1024,
      statsUs: stats,
      raw,
    }),
  );
} finally {
  p.restore();
}
