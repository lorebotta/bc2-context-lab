import { setLogCapture } from "../src/logger.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { openSqliteDatabase } from "../src/storage/driver.js";
import { migrateSchema } from "../src/storage/schema.js";
import { egressStateRead, egressStateAppend } from "../src/storage/egress-state.js";

test("the serving presence query preserves the existing zero and nonzero verdicts per session", () => {
    const { db } = openSqliteDatabase(":memory:");
    try {
        migrateSchema(db, { legacyTables: false });
        const old = db.prepare(`SELECT (SELECT COUNT(*) FROM egress_state WHERE session_id = ?) AS s,
                    (SELECT COUNT(*) FROM egress_flow WHERE session_id = ?) AS f`);
        let sql = "";
        const traced = new Proxy(db, {
            get(target, key) {
                if (key !== "prepare") return Reflect.get(target, key, target);
                return (statement: string) => {
                    if (statement.includes(" AS s,") && statement.includes(" AS f")) sql = statement;
                    return db.prepare(statement);
                };
            },
        });
        assert.deepEqual(egressStateRead(traced, "empty"), []);
        assert.equal(sql.match(/EXISTS\(SELECT 1 FROM/g)?.length, 2);
        assert.doesNotMatch(sql, /COUNT/i);
        const proposed = db.prepare(sql);
        const insert = (rid: number) => ({
            type: "I" as const,
            rid,
            after: rid > 1 ? rid - 1 : null,
            msgid: "row" + rid,
            tokens: 1,
            typeTag: "text",
            bytes: "x",
        });
        egressStateAppend(db, "other", [insert(1)], 1);
        for (const n of [0, 1, 21]) {
            for (const m of [0, 1, 21]) {
                const session = "s" + n + "'" + m;
                const count = Math.max(n, m);
                if (count)
                    egressStateAppend(
                        db,
                        session,
                        Array.from({ length: count }, (_, i) => insert(i + 1)),
                        1,
                    );
                db.prepare("DELETE FROM egress_state WHERE session_id = ? AND rid > ?").run(session, n);
                db.prepare("DELETE FROM egress_flow WHERE session_id = ? AND rid > ?").run(session, m);
                const before = old.get(session, session) as { s: number; f: number };
                const after = proposed.get(session, session) as { s: number; f: number };
                assert.deepEqual([before.s, before.f], [n, m]);
                assert.deepEqual([after.s, after.f], [Number(n > 0), Number(m > 0)]);
                assert.equal(after.s > 0 && after.f === 0, before.s > 0 && before.f === 0);
                assert.equal(after.s === 0 && after.f > 0, before.s === 0 && before.f > 0);
            }
        }
        assert.equal(egressStateRead(db, "other").length, 1);
    } finally {
        db.close();
    }
});

test("producer guard checks every positional row and repairs the same damage as named rows", (t) => {
    const dbModes = [false, true] as const;
    function observe(tuples: boolean) {
        const { db } = openSqliteDatabase(":memory:");
        const calls: string[] = [];
        const logs: string[] = [];
        const seen: string[] = [];
        const sid = "current";
        try {
            migrateSchema(db, { legacyTables: false });
            const traced = new Proxy(db, {
                get(target, key) {
                    if (key !== "prepare") return Reflect.get(target, key, target);
                    return (sql: string) => {
                        const stmt = db.prepare(sql);
                        if (!sql.includes("MAX(f2.op_seq)")) return stmt;
                        seen.push(sql);
                        return {
                            ...stmt,
                            allTuples: tuples
                                ? (...params: unknown[]) => {
                                      calls.push("tuples");
                                      if (stmt.allTuples) return stmt.allTuples(...params);
                                      return stmt.all(...params).map((value) => {
                                          const { rid, so, fo } = value as { rid: number; so: number; fo: number };
                                          return [rid, so, fo];
                                      });
                                  }
                                : undefined,
                            all(...params: unknown[]) {
                                calls.push("named");
                                return stmt.all(...params);
                            },
                        };
                    };
                },
            });
            setLogCapture((_level, text) => {
                if (text.includes("producing op")) logs.push(text);
            });
            assert.deepEqual(egressStateRead(traced, sid), []);
            for (const name of ["foreign", sid]) {
                egressStateAppend(
                    db,
                    name,
                    Array.from({ length: 31 }, (_, i) => ({
                        type: "I" as const,
                        rid: i + 1,
                        after: i || null,
                        msgid: "r" + i,
                        typeTag: "text",
                        tokens: 1,
                        bytes: "x" + i,
                    })),
                    1,
                );
            }
            egressStateAppend(db, sid, [{ type: "U", rid: 31, msgid: "r30", bytes: "current" }], 2);
            const view = egressStateRead(traced, sid);
            assert.equal(view.at(-1)?.opSeq, 32);
            assert.equal(view.at(-1)?.bytes, "current");
            for (const rid of [1, 17, 31]) {
                db.prepare("UPDATE egress_state SET op_seq=42 WHERE session_id=? AND rid=?").run(sid, rid);
                const repaired = egressStateRead(traced, sid);
                assert.equal(repaired.at(-1)?.bytes, "current");
                assert.deepEqual(egressStateRead(traced, sid), view);
                assert.equal(egressStateRead(traced, "foreign").at(-1)?.opSeq, 31);
            }
            assert.equal(logs.length, 3);
            assert.match(logs[2], /rid 31 points at op_seq 42 but the flow says its producing op is 32/);
            assert.deepEqual(calls, Array(11).fill(tuples ? "tuples" : "named"));
            return { view, logs, seen };
        } finally {
            setLogCapture(null);
            db.close();
        }
    }
    const [named, positional] = dbModes.map(observe);
    assert.deepEqual(positional, named);
    t.diagnostic(
        "11 reads per decoder, including empty, isolated, updated, first/middle/last damage and repaired views",
    );
});
