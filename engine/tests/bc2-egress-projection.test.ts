import { test } from "node:test";
import assert from "node:assert/strict";
import { assignRefs, createInitialState, createCore, defaultConfig, prune } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { stampEgressRids } from "../src/server/egress-lane-io.js";
import { buildEgressViewRows, type EgressOpLogStore } from "../src/storage/egress-record.js";
import { diffEgressView } from "../src/storage/egress-state.js";

process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

test("raw replay must reserve rows for visible summaries only and keep the fresh tail in ledger order", () => {
    const config = defaultConfig(100000);
    const messages: BiliMessage[] = Array.from({ length: 10 }, (_, i) => ({
        id: "history-" + i,
        role: i % 2 ? "user" : "assistant",
        contentType: "text",
        text: (i + " abcde").repeat(1500),
    }));
    const first = createInitialState();
    first.messageRefs = assignRefs(messages, { existing: first.messageRefs, nextIndex: 1 }).map;
    const { state } = createCore().applyCompression({
        messages,
        state: first,
        config,
        ranges: [{ startRef: "m00001", endRef: "m00005", summary: "known summary ".repeat(10) }],
    });
    assert.equal(state.blocks.length, 1);
    const rows = buildEgressViewRows(prune(messages, state), "standing");
    diffEgressView([], rows, 10);
    const high = Math.max(...rows.map((r) => r.rid ?? 0));
    const store = { egressStateView: () => rows, egressStateMaxRid: () => high } as unknown as EgressOpLogStore;
    const replay: BiliMessage[] = [
        ...messages,
        { id: "new-1", contentType: "text", role: "assistant", text: "same content" },
        { id: "new-2", contentType: "text", role: "user", text: "same content" },
    ];
    const snapshot = JSON.stringify({ rows, state, replay });
    // Control isolates the original bug: the raw diff spends row numbers
    // on all five already archived messages.
    const unprojected = stampEgressRids(store, "s", replay, undefined);
    assert.ok((unprojected.at(-1)?.ledgerSeq ?? 0) > high + 2);
    const predicted = stampEgressRids(store, "s", replay, undefined, state, config.isCompressTool);
    assert.ok(JSON.stringify({ rows, state, replay }) === snapshot);
    const actual = buildEgressViewRows(prune(predicted, state), "standing");
    diffEgressView(rows, actual, high);
    assert.deepEqual(
        predicted.slice(-2).map((m) => m.ledgerSeq),
        [high + 1, high + 2],
    );
    for (const [i, m] of predicted.entries()) {
        const row = actual.find((r) => r.msgid === m.id);
        if (!row) assert.strictEqual(m, replay[i]);
        else assert.equal(m.ledgerSeq, row.rid);
    }
    assert.strictEqual(stampEgressRids(store, "s", predicted, undefined, state, config.isCompressTool), predicted);
});
