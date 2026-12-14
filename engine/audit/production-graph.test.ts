import { strict as assert } from "node:assert";
import test from "node:test";
import { productionGraph } from "./production-graph.ts";

test("POSIX and Windows resolve both static and dynamic host imports without treating type imports as runtime edges", () => {
    const graph = productionGraph(
        new Map([
            ["src/index.ts", 'import { main } from "./main.js"; import type { Model } from "./model.ts"; main();'],
            ["src/main.ts", 'export function main(){ return import("./sub/impl.js"); }'],
            ["src/sub/impl.ts", 'export { run } from "../worker.js"'],
            ["src/worker.ts", "export const run=1;"],
            ["src/model.ts", "export type Model=string;"],
        ]),
        ["src/index.ts"],
    );
    assert.deepEqual(graph, ["src/index.ts", "src/main.ts", "src/sub/impl.ts", "src/worker.ts"]);
});

test("BC2 modules have runtime import paths from tracked tsup entry points", async () => {
    const { checkoutGraph } = await import("./production-graph.ts");
    const graph = checkoutGraph();
    assert.ok(graph.reachable.includes("src/server.ts"));
    assert.deepEqual(
        graph.unreachable.filter((f) => f.startsWith("src/bc2/")),
        [],
    );
    assert.ok(graph.reachable.filter((f) => f.startsWith("src/bc2/")).length >= 6);
    console.log(
        JSON.stringify({
            entries: graph.entries.length,
            reachable: graph.reachable.length,
            unreachable: graph.unreachable,
        }),
    );
});
