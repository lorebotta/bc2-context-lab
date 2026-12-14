// Time the unmodified serving read in an in-memory SQLite database.
// Grow the log by 2,000 inserts per batch. Retire the entire previous
// batch, retaining exactly 2,000 live rows at each sampling point.
import assert from "node:assert/strict";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressStateAppend, egressStateRead, type EgressOp } from "../src/storage/egress-state.ts";

const { db, engine } = openSqliteDatabase(":memory:");
const id = "s".repeat(43);
const width = 2000;
const columns = ["view", "insertion", "producer", "counts", "total"] as const;
type Cost = Record<(typeof columns)[number], number>;
let current: Partial<Cost> = {};

const instrumented = new Proxy(db, {
    get(target, key) {
        if (key !== "prepare") return Reflect.get(target, key, target);
        return (sql: string) => {
            const statement = db.prepare(sql);
            const label = sql.includes("ORDER BY pos ASC") ? "view"
                : sql.includes("LEFT JOIN egress_flow") ? "insertion"
                : sql.includes("MAX(f2.op_seq)") ? "producer"
                : sql.includes(" AS s,") && sql.includes(" AS f") ? "counts" : undefined;
            assert.ok(label, "unclassified query");
            return new Proxy(statement, {
                get(stmt, method) {
                    const fn = Reflect.get(stmt, method, stmt);
                    if (typeof fn !== "function") return fn;
                    return (...args: unknown[]) => {
                        const t = performance.now();
                        const result = Reflect.apply(fn, stmt, args);
                        assert.equal(current[label], undefined, "duplicate probe");
                        current[label] = performance.now() - t;
                        return result;
                    };
                },
            });
        };
    },
});

function measure(last: number) {
    const samples: Cost[] = [];
    for (let i = 0; i < 35; i++) {
        current = {};
        const t = performance.now();
        const view = egressStateRead(instrumented, id);
        current.total = performance.now() - t;
        assert.equal(view.length, width);
        for (const [pos, row] of view.entries()) {
            const rid = last - width + pos + 1;
            assert.equal(row.rid, rid);
            assert.equal(row.msgid, "m" + rid);
            assert.equal(row.bytes, payload(rid));
        }
        for (const key of columns) assert.ok(Number.isFinite(current[key]) && current[key]! >= 0);
        if (i >= 5) samples.push(current as Cost);
    }
    const p50 = Object.fromEntries(columns.map((name) => [name, samples.map((s) => s[name]).sort((a, b) => a - b)[15]]));
    const { n } = db.prepare("SELECT COUNT(*) n FROM egress_flow WHERE session_id=?").get(id) as { n: number };
    assert.equal(n, last + last / width - 1);
    return { last, operations: n, p50, samples };
}

function payload(rid: number) {
    return JSON.stringify({ role: rid % 2 ? "user" : "assistant", content: "x".repeat(240) + rid });
}

try {
    migrateSchema(db, { legacyTables: false });
    const results = [];
    for (let batch = 0; batch < 15; batch++) {
        const previous = batch * width;
        const ops: EgressOp[] = [];
        if (batch) ops.push({ type: "D", start: previous - width + 1, end: previous });
        for (let i = 1; i <= width; i++) {
            const rid = previous + i;
            ops.push({
                type: "I", rid, after: i === 1 ? null : rid - 1, msgid: "m" + rid,
                typeTag: "text", tokens: 100, bytes: payload(rid),
            });
        }
        egressStateAppend(db, id, ops, batch);
        if ([0, 4, 9, 14].includes(batch)) results.push(measure(previous + width));
    }
    const report = { engine, node: process.version, os: process.platform, arch: process.arch, width, results };
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} finally {
    db.close();
}
