import assert from "node:assert/strict";
import { createContextOrchestrator } from "billion-context/bc2";

const endpoint = "http://127.0.0.1:9/synthetic";
const body = '{"model":"m"}';
let cases = 0;
for (const wire of ["openai", "anthropic", "responses", "google"]) {
    for (const mode of ["exact", "larger", "window", "upper", "revision"]) {
        let reads = 0;
        const app = createContextOrchestrator([{
            endpoint, wire, model: "m", revision: "r", window: 200, maxInput: 200, maxOutput: 20, margin: 10,
            count() {
                if (mode === "window") Reflect.set(this, "window", 500);
                return {
                    get upper() {
                        if (mode === "upper") return ++reads === 1 ? 171 : 1;
                        return mode === "exact" || mode === "revision" ? 170 : 171;
                    },
                    get revision() {
                        return mode === "revision" && ++reads === 1 ? "stale" : "r";
                    },
                };
            },
        }]);
        const result = await app.prepare({
            endpoint, body, signal: new AbortController().signal, stage: async () => null,
        });
        assert.equal(result.ok, mode === "exact", wire + " " + mode);
        if (!result.ok) assert.equal(result.code, "BUDGET_EXCEEDED");
        cases++;
    }
}
console.log(JSON.stringify({ cases }));
