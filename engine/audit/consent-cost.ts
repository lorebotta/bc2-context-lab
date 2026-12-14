import assert from "node:assert/strict";
import { remotePolicy } from "../src/bc2/security/memory-policy.js";

const safe = remotePolicy({ version: "1", currentVersion: () => "1" });
for (const word of ["abc", "eyJ", "eyJ.", "private ", "token "]) {
    const text = word.repeat(Math.trunc(100000 / word.length));
    const samples = [];
    for (let i = 0; i < 5; i++) {
        const start = performance.now();
        const allowed = safe({ text });
        samples.push(Number((performance.now() - start).toFixed(2)));
        assert.equal(allowed, true);
    }
    console.log(JSON.stringify({ word, chars: text.length, ms: samples }));
}
