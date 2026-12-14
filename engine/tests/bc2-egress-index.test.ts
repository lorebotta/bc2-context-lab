import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmrf } from "./tmp-rm.js";
import assert from "node:assert/strict";
import { openSqliteDatabase } from "../src/storage/driver.js";
import { migrateSchema } from "../src/storage/schema.js";
import { UnifiedStore } from "../src/storage/store.js";
import { LegacyViewBuilder } from "../src/storage/ingest.js";
import { rebuildEgressKstateOverlay } from "../src/storage/egress-block.js";
import { buildEgressViewRows } from "../src/storage/egress-record.js";
import { renderCoreId } from "../src/msgid-pin.js";
import {
    egressArchivedRefs, egressStateRead, egressStateAppend, EgressStateCorruptError,
    egressStateAt, egressFlowWalkBack, egressReplay, EGRESS_SYSTEM_MSGID, type EgressViewRow, type EgressOp,
} from "../src/storage/egress-state.js";

const ids = ["constructor", "toString", "__proto__", "plain"];
function verifyReferenceKeys(state: Record<string, unknown>) {
    const { byRaw, byRef } = state.messageRefs as { byRaw: Record<string, string>; byRef: Record<string, string> };
    assert.equal(Object.getPrototypeOf(byRaw), Object.prototype);
    for (const [i, id] of ids.entries()) {
        const ref = "m0000" + (i + 1);
        assert.ok(Object.hasOwn(byRaw, id), id);
        assert.equal(byRaw[id], ref);
        assert.equal(byRef[ref], id);
    }
}

test("legacy cold load keeps literal reference keys", () => {
    const view = new LegacyViewBuilder({
        sessionId: "s", createdAt: 1, updatedAt: 2, nextBlockId: 1, nextRunId: 1,
        metaJson: "{}", metadataJson: "{}", kstateJson: "{}", statsJson: "{}", tailJson: "{}", ccrJson: null,
    }, ids.map((rawId, ord) => ({ rawId, ord, ref: "m0000" + (ord + 1) })), []);
    verifyReferenceKeys(view.finish().state);
});

for (const explicit of [true, false]) {
    test("egress cold load keeps literal reference and timestamp keys, explicit=" + explicit, () => {
        const rows = ids.map((id, i) => ({
            rid: i + 1, msgid: explicit ? id : "", bytes: JSON.stringify({ id }), type: "text", tokens: 1, ts: i + 10,
        }));
        const state = rebuildEgressKstateOverlay({ blocks: new Map(), kstate: null }, rows);
        verifyReferenceKeys(state);
        assert.deepEqual(state.tsStamps, Object.fromEntries(ids.map((id, i) => [id, i + 10])));
    });
}

test("SQLite timestamp fallback keeps a literal message key", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "bc2-timestamps-"));
    t.after(() => rmrf(dir));
    const store = UnifiedStore.open(join(dir, "index.db"), undefined, { legacyTables: false });
    try {
        store.egressAppendTurn("s", [{
            type: "I", rid: 1, msgid: "__proto__", after: null, typeTag: "text", tokens: 1, bytes: "text", ts: 100,
        }], 0, 200);
        assert.deepEqual(store.egressTsStamps("s"), { ["__proto__"]: 100 });
    } finally {
        store.close();
    }
});

for (const legacyTables of [false, true])
    test("producer integrity uses the session and row number across migration, legacy=" + legacyTables, () => {
        const { db } = openSqliteDatabase(":memory:");
        try {
            const { to } = migrateSchema(db, { legacyTables });
            const plans: string[] = [];
            const traced = new Proxy(db, {
                get(target, key) {
                    if (key === "prepare")
                        return (sql: string) => {
                            if (sql.includes("MAX(f2.op_seq)")) {
                                const rows = db.prepare("EXPLAIN QUERY PLAN " + sql).all("s") as { detail: string }[];
                                plans.push(...rows.filter((r) => r.detail.includes("SEARCH f2")).map((r) => r.detail));
                            }
                            return target.prepare(sql);
                        };
                    const value = Reflect.get(target, key, target);
                    return typeof value === "function" ? value.bind(target) : value;
                },
            });
            egressStateAppend(
                db,
                "s",
                [
                    { type: "I", rid: 1, msgid: "first", after: null, typeTag: "text", tokens: 1, bytes: "old" },
                    { type: "I", rid: 2, msgid: "second", after: 1, typeTag: "text", tokens: 1, bytes: "kept" },
                    { type: "U", rid: 1, msgid: "first", bytes: "updated" },
                ],
                100,
            );
            const orderPlan = db
                .prepare("EXPLAIN QUERY PLAN SELECT * FROM egress_state WHERE session_id=? ORDER BY pos ASC")
                .all("s") as { detail: string }[];
            assert.ok(
                orderPlan.every((r) => !r.detail.includes("TEMP B-TREE")),
                JSON.stringify(orderPlan),
            );
            const initial = egressStateRead(traced, "s");
            assert.deepEqual(
                initial.map((r) => r.bytes),
                ["updated", "kept"],
            );
            assert.match(plans[0], /session_id=\? AND rid=\?/);
            db.exec("DROP INDEX idx_egress_flow_producer");
            assert.deepEqual(egressStateRead(db, "s"), initial);
            assert.deepEqual(migrateSchema(db, { legacyTables }), { from: to, to });
            assert.deepEqual(egressStateRead(traced, "s"), initial);
            assert.equal(plans.length, 2);
            assert.equal(plans[1], plans[0]);
            db.exec("UPDATE egress_state SET op_seq=1 WHERE session_id='s' AND rid=1");
            // Damage to a projection is repairable. A missing insertion in
            // the authoritative flow must still stop reconstruction.
            egressStateRead(db, "s");
            assert.deepEqual(egressStateRead(db, "s"), initial);
            db.exec("DELETE FROM egress_flow WHERE session_id='s' AND op_seq=1");
            assert.throws(() => egressStateRead(db, "s"), EgressStateCorruptError);
        } finally {
            db.close();
        }
    });
test("pure tail appends do not scan the live suffix, even after a middle insertion and deletion", () => {
    const { db } = openSqliteDatabase(":memory:");
    try {
        migrateSchema(db, { legacyTables: false });
        let shifts = 0;
        const traced = new Proxy(db, {
            get(target, key) {
                if (key === "prepare")
                    return (sql: string) => {
                        const stmt = target.prepare(sql);
                        if (!sql.startsWith("UPDATE egress_state SET pos = pos + 1")) return stmt;
                        return {
                            run: (...args: unknown[]) => {
                                shifts++;
                                return stmt.run(...args);
                            },
                        };
                    };
                const value = Reflect.get(target, key, target);
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
        const insert = (rid: number, after: number | null) => ({
            type: "I" as const,
            rid,
            after,
            msgid: "entry" + rid,
            tokens: 1,
            typeTag: "text",
            bytes: "x",
        });
        egressStateAppend(
            traced,
            "tail",
            Array.from({ length: 100 }, (_, i) => insert(i + 1, i || null)),
            100,
        );
        assert.equal(shifts, 0);
        egressStateAppend(traced, "tail", [insert(101, 2), { type: "D", start: 99, end: 100 }, insert(102, 98)], 101);
        assert.equal(shifts, 1);
        assert.deepEqual(
            egressStateRead(db, "tail").map((r) => r.rid),
            [1, 2, 101, ...Array.from({ length: 96 }, (_, i) => i + 3), 102],
        );
    } finally {
        db.close();
    }
});
test("materialized reads omit the unused system input and preserve every live field in the row fallback", () => {
    const { db } = openSqliteDatabase(":memory:");
    try {
        migrateSchema(db, { legacyTables: false });
        egressStateAppend(
            db,
            "packed",
            [
                {
                    type: "I",
                    rid: 1,
                    after: null,
                    msgid: "first",
                    tokens: 1,
                    typeTag: "text",
                    role: "assistant",
                    ts: 42,
                    partNum: 1,
                    bytes: "z",
                },
                { type: "I", rid: 2, after: 1, msgid: "second", tokens: 4, typeTag: "text", bytes: "🌊" },
            ],
            100,
        );
        const projections: string[] = [];
        const fallback = new Proxy(db, {
            get(target, key) {
                if (key === "prepare")
                    return (sql: string) => {
                        const stmt = target.prepare(sql);
                        if (!sql.includes("ORDER BY pos ASC")) return stmt;
                        projections.push(sql);
                        return { all: (...args: unknown[]) => stmt.all(...args) };
                    };
                const value = Reflect.get(target, key, target);
                return typeof value === "function" ? value.bind(target) : value;
            },
        });
        const fast = egressStateRead(db, "packed");
        const regular = egressStateRead(fallback, "packed");
        assert.deepEqual(fast, regular);
        assert.equal(regular[0].partNum, 1);
        assert.equal(regular[0].ts, 42);
        assert.equal(regular[1].bytes, "🌊");
        assert.equal(projections.length, 1);
        assert.doesNotMatch(projections[0], /sys_in/);
    } finally {
        db.close();
    }
});
test("tuple reads restore named columns after success and binding errors", () => {
    const { db } = openSqliteDatabase(":memory:");
    try {
        const statement = db.prepare("SELECT ? AS item");
        if (statement.allTuples) {
            assert.deepEqual(statement.allTuples("one"), [["one"]]);
            assert.equal(Reflect.get(statement.get("two") as object, "item"), "two");
            assert.throws(() => statement.allTuples!({}, "too", "many"));
        }
        assert.equal(Reflect.get(statement.all("three")[0] as object, "item"), "three");
    } finally {
        db.close();
    }
});

test("tail replay, historical reads and walk-back avoid a full prefix scan per row", (t) => {
    const { db } = openSqliteDatabase(":memory:");
    const count = 2048;
    const id = "bc2-replay";
    const ops = Array.from({ length: count }, (_, i) => ({
        type: "I" as const, rid: i + 1, after: i || null, msgid: id + i, tokens: 1, typeTag: "text", bytes: String(i),
    }));
    try {
        migrateSchema(db, { legacyTables: false });
        egressStateAppend(db, id, ops, 1);
        const first = ops[0].msgid;
        const findIndex = Array.prototype.findIndex;
        let scans = 0;
        // Count actual predicate calls in these synchronous replays only.
        // No machine-specific time threshold. Leave other arrays untouched.
        const tracked = function (
            this: EgressViewRow[],
            predicate: (row: EgressViewRow, i: number, view: EgressViewRow[]) => boolean,
            receiver?: unknown,
        ) {
            if (this[0]?.msgid !== first) return findIndex.call(this, predicate, receiver);
            return findIndex.call(this, (row, i) => {
                scans++;
                return predicate.call(receiver, row, i, this);
            });
        };
        const observed: number[] = [];
        Object.defineProperty(Array.prototype, "findIndex", { value: tracked });
        try {
            for (const replay of [
                () => egressReplay([], ops, id),
                () => egressStateAt(db, id, count),
                () => egressFlowWalkBack(db, id)!.view,
            ]) {
                scans = 0;
                const view = replay();
                observed.push(scans);
                assert.deepEqual(view.map((row) => row.bytes), ops.map((op) => op.bytes));
            }
        } finally {
            Object.defineProperty(Array.prototype, "findIndex", { value: findIndex });
        }
        t.diagnostic(JSON.stringify({ count, scans: observed }));
        assert.ok(observed.every((n) => n <= 2 * count), JSON.stringify(observed));
    } finally {
        db.close();
    }
});

test("replay positions stay exact across front and middle splices and a corrupt tail", () => {
    const { db } = openSqliteDatabase(":memory:");
    try {
        migrateSchema(db, { legacyTables: false });
        const insert = (rid: number, after: number | null) => ({
            type: "I" as const, rid, after, msgid: "row" + rid, tokens: 1, typeTag: "text", bytes: String(rid),
        });
        const ops = [
            insert(1, null), insert(2, 1), insert(3, 2), insert(4, null), insert(5, 1),
            { type: "U" as const, rid: 2, msgid: "row2", bytes: "changed" },
            { type: "D" as const, start: 1, end: 5 }, insert(6, 4), insert(7, 3),
        ];
        egressStateAppend(db, "s", ops, 1);
        const expected = [[4, "4"], [6, "6"], [2, "changed"], [3, "3"], [7, "7"]];
        const values = (view: EgressViewRow[]) => view.map((row) => [row.rid, row.bytes]);
        assert.deepEqual(values(egressReplay([], ops)), expected);
        assert.deepEqual(values(egressStateAt(db, "s", ops.length)), expected);
        assert.deepEqual(values(egressStateRead(db, "s")), expected);
        assert.throws(() => egressReplay([], [...ops, insert(8, 5)]), EgressStateCorruptError);
        db.prepare("UPDATE egress_flow SET payload=? WHERE session_id=? AND op_seq=?")
            .run(JSON.stringify({ after: 5, type: "text", tokens: 1 }), "s", ops.length);
        assert.throws(() => egressStateAt(db, "s", ops.length), EgressStateCorruptError);
        const prefix = egressFlowWalkBack(db, "s")!;
        assert.equal(prefix.seq, ops.length - 1);
        assert.deepEqual(values(prefix.view), expected.slice(0, -1));
    } finally {
        db.close();
    }
});

test("mixed replay agrees with an independent positional history at sampled revisions", () => {
    const { db } = openSqliteDatabase(":memory:");
    let seed = 0x7d16;
    const random = (n: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor((seed / 2 ** 32) * n);
    };
    const id = "mixed";
    const ops: EgressOp[] = [];
    const rows: { rid: number; bytes: string; opSeq: number }[] = [];
    const project = (view: EgressViewRow[]) => view.map(({ rid, bytes, opSeq }) => ({ rid, bytes, opSeq }));
    let next = 0;
    try {
        migrateSchema(db, { legacyTables: false });
        for (let batch = 0; batch < 24; batch++) {
            const start = ops.length;
            for (let i = 0; i < 50; i++) {
                const opSeq = ops.length + 1;
                const bytes = "line" + opSeq;
                const change = random(10);
                if (rows.length < 3 || change < 5) {
                    const pos = rows.length ? 1 + random(rows.length) : 0;
                    const rid = next++;
                    ops.push({
                        type: "I", rid, after: pos ? rows[pos - 1].rid : null,
                        msgid: rid === 0 ? EGRESS_SYSTEM_MSGID : "r" + rid, typeTag: "text", tokens: 1, bytes,
                    });
                    rows.splice(pos, 0, { rid, bytes, opSeq });
                } else {
                    const pos = 1 + random(rows.length - 1);
                    const { rid } = rows[pos];
                    if (change < 8) {
                        ops.push({ type: "U", rid, msgid: "r" + rid, bytes });
                        rows[pos] = { rid, bytes, opSeq };
                    } else {
                        const last = Math.min(rows.length - 1, pos + random(3));
                        ops.push({ type: "D", start: rid, end: rows[last].rid });
                        rows.splice(pos, last + 1 - pos);
                    }
                }
            }
            egressStateAppend(db, id, ops.slice(start), batch + 1);
            assert.deepEqual(egressReplay([], ops).map(({ rid, bytes }) => [rid, bytes]), rows.map((r) => [r.rid, r.bytes]));
            assert.deepEqual(project(egressStateRead(db, id)), rows);
            assert.deepEqual(project(egressStateAt(db, id, ops.length)), rows);
            const prefix = egressFlowWalkBack(db, id)!;
            assert.equal(prefix.seq, ops.length);
            assert.deepEqual(project(prefix.view), rows);
        }
    } finally {
        db.close();
    }
});

const hashPart = "h_0123456789abcdef#p1";
const splitIds = ["agent", "agent#p1", renderCoreId("agent#p1", 0), renderCoreId("agent#p1", 1), hashPart];
const splitRows = buildEgressViewRows(splitIds.map(id => ({ id, role: "user", text: "fixture" })), undefined)
    .map((row, i) => ({ ...row, rid: i + 1, ts: 100 + i }));

test("cold refs distinguish an escaped element from a sibling and preserve server-issued part IDs", () => {
    assert.deepEqual(splitRows.map(row => row.msgid), ["agent", "agent", "agent#p1", "agent#p1", ""]);
    const state = rebuildEgressKstateOverlay({ blocks: new Map(), kstate: null }, splitRows);
    const refs = state.messageRefs as { byRaw: Record<string, string>; byRef: Record<string, string> };
    assert.deepEqual(refs.byRaw, Object.fromEntries(splitIds.map((id, i) => [id, "m0000" + (i + 1)])));
    assert.deepEqual(Object.values(refs.byRef), splitIds);
    assert.deepEqual(state.tsStamps, Object.fromEntries(splitIds.map((id, i) => [id, 100 + i])));
});

test("archived search preserves the same five core IDs after deletion from the live view", () => {
    const { db } = openSqliteDatabase(":memory:");
    try {
        migrateSchema(db, { legacyTables: false });
        const ops = splitRows.map((r): EgressOp => ({
            type: "I", msgid: r.msgid, rid: r.rid, after: r.rid === 1 ? null : r.rid - 1,
            partNum: r.partNum, tokens: r.tokens, typeTag: r.type, bytes: r.bytes,
        }));
        egressStateAppend(db, "parts", [...ops, { type: "D", start: 1, end: 5 }], 100);
        const wrong = renderCoreId(hashPart, 1);
        const found = egressArchivedRefs(db, "parts", new Set([...splitIds, wrong]));
        assert.deepEqual([...found], splitIds.map((id, i) => [id, "m0000" + (i + 1)]));
        egressStateAppend(db, "parts", [
            { type: "I", msgid: "", rid: 6, after: null, partNum: 1, tokens: 1, typeTag: "text",
                bytes: JSON.stringify({ id: "h_0123456789abcdee#p1" }) },
            { type: "U", msgid: "", rid: 6, bytes: JSON.stringify({ id: hashPart }) },
        ], 200);
        assert.equal(egressArchivedRefs(db, "parts", new Set([hashPart])).size, 0);
    } finally { db.close(); }
});

test("archived search spans use only unambiguous retired identities from a bounded validated flow", () => {
    const {db} = openSqliteDatabase(":memory:");
    try {
        migrateSchema(db, {legacyTables:false});
        const add = (rid: number, id: string, msgid = "", partNum?: number): EgressOp => ({
            type: "I", rid, msgid, after: rid === 1 ? null : rid-1, tokens: 1, typeTag: "text", partNum,
            bytes: JSON.stringify({id, text:"fixture"}),
        });
        egressStateAppend(db, "other", [add(1,"private"),{type:"D",start:1,end:1}], 100);
        egressStateAppend(db, "one", [
            add(1,"raw"), add(2,"twice"), add(3,"twice"), add(4,"named#p1","named",1),
            add(5,"changed"), add(6,"retained"), add(7,"replaced"),
            {type:"U",rid:5,msgid:"",bytes:JSON.stringify({id:"replaced"})},
            {type:"D",start:1,end:5}, {type:"D",start:7,end:7},
        ], 100);
        const wanted = new Set(["raw","twice","named","named#p1","changed","replaced","private","retained"]);
        assert.deepEqual([...egressArchivedRefs(db,"one",wanted)], [["raw","m00001"],["named#p1","m00004"]]);
        assert.equal(egressArchivedRefs(db,"one",new Set(["private"])).size,0);
        db.prepare("DELETE FROM egress_flow WHERE session_id=? AND op_seq=?").run("one",2);
        assert.equal(egressArchivedRefs(db,"one",wanted).size,0);
        db.prepare("UPDATE egress_flow SET bytes=zeroblob(8388609) WHERE session_id=? AND op_seq=1").run("other");
        assert.equal(egressArchivedRefs(db,"other",wanted).size,0);
    } finally { db.close(); }
});
