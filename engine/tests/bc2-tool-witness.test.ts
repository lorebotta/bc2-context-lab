import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lookupToolWitness, recordToolWitness, resetToolRingForTest, witnessHash } from "../src/tool-ring.ts";

test("a call without a bare tool name or with positional arguments leaves no witness", () => {
    resetToolRingForTest();
    for (const [name,args] of [["mcp__bili__", "{}"], ["compress", "[]"], ["compress", "[{}]"]]) {
        recordToolWitness("parent", name, args);
        assert.equal(lookupToolWitness(name, args).size, 0);
        assert.equal(witnessHash(name, args), "");
    }
    assert.equal(witnessHash("compress", []), "");
});

test("non-serializable arguments cannot interrupt observation or match a valid call", () => {
    resetToolRingForTest();
    recordToolWitness("retained", "compress", { body: null });
    const cycle: Record<string, unknown> = {};
    cycle.body = cycle;
    for (const bad of [cycle, { body: 1n }, { body: undefined }, { body: [NaN] }, { body: Infinity }]) {
        assert.doesNotThrow(() => recordToolWitness("other", "compress", bad));
        assert.equal(witnessHash("compress", bad), "");
        assert.deepEqual([...lookupToolWitness("compress", bad)], []);
    }
    assert.equal(witnessHash("compress", '{"body":1e400}'), "");
    assert.deepEqual([...lookupToolWitness("compress", { body: null })], ["retained"]);
    assert.deepEqual([...lookupToolWitness("compress", {})], []);
});

test("object and string arguments keep the historical hash without mutating caller data", () => {
    const canonical = '{"__proto__":"user data","args":[{"n":1,"z":2},true,null,"🦀"],"nested":{"conversation_id":"retain"}}';
    const original = '{"conversation_id":"drop","nested":{"conversation_id":"retain"},"args":[{"z":2,"n":1},true,null,"🦀"],"__proto__":"user data"}';
    const expected = createHash("sha256").update("compress\0" + canonical).digest("hex");
    const args = Object.freeze(JSON.parse(original));
    assert.equal(witnessHash("mcp__bili__compress", original), expected);
    assert.equal(witnessHash("compress", args), expected);
    assert.equal(JSON.stringify(args), original);
    assert.equal(witnessHash("acp_status", ""), witnessHash("acp_status", {}));
    assert.equal(witnessHash("acp_status", undefined), witnessHash("acp_status", {}));
});
