import test from "node:test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";

test("M14 predeclared symbol tasks refer to disjoint declarations in the pinned corpus", () => {
    const tasks = JSON.parse(readFileSync("audit/symbol-tasks.json", "utf8"));
    assert.equal(tasks.pin, JSON.parse(readFileSync("audit/repository-search.json", "utf8")).pin);
    assert.deepEqual([tasks.dev.length, tasks.evaluation.length, tasks.absent.length], [6, 12, 8]);
    const positives = [...tasks.dev, ...tasks.evaluation];
    const queries = [...positives.flatMap(([, name, q]) => [name, q]), ...tasks.absent];
    assert.equal(new Set(queries).size, 44);
    const files = new Map<string, string>();
    for (const [path, name, query] of positives) {
        assert.match(path, /^src\/(?:[a-z-]+\/|bc2\/)*[a-z-]+\.ts$/);
        assert.match(name, /^[a-zA-Z]+$/);
        assert.ok(!query.toLowerCase().includes(name.toLowerCase()));
        const text =
            files.get(path) ??
            execFileSync("git", ["show", tasks.pin + ":" + path], {
                encoding: "utf8",
                env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
            });
        files.set(path, text);
        assert.match(text, new RegExp("export (?:async )?(?:class|function) " + name + "\\b"));
    }
    assert.equal(files.size, 18);
});
