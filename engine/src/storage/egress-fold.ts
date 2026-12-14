/** Fold write: message-plane batch + block-plane batch in ONE transaction
 *  (discussions/8312, the "the egress tables are the kernel's input domain"
 *  flip). A fold is just ops — D × covered originals + I (the summary
 *  message) — and a fold that touches blocks is TWO tables' worth of ops.
 *  Before this module those two batches were two transactions: the block
 *  batch ran best-effort AFTER the message batch (egress-record's
 *  ledgerEgressBlocks), so a crash between them left a half-fold — flow D'd
 *  the covered rows but the block table never learned about the fold, and
 *  the block ledger self-healed only on a LATER turn. This module makes the
 *  pair all-or-nothing: either both batches commit or neither does.
 *
 *  The two halves are exactly the transaction bodies the standalone writers
 *  use (egressAppendTurnBody / egressBlockAppendBody), so the fold write and
 *  the single-plane writes share every invariant: the op_seq guard, the
 *  one-shot rid check, the replay-then-apply discipline (#7577 b-fix), the
 *  block-batch validation against the materialized live view, and the
 *  state/ops count assertions. The block rows' flow watermark pointer still
 *  reads inside the same transaction — it sees this turn's message rows, the
 *  same value the two-transaction sequence produced.
 *
 *  Empty message ops are legal here (a turn whose only change is the block
 *  ledger — e.g. the /tool compress endpoint's out-of-band block born with
 *  no flow ops): the guard still serializes, the flow still gets nothing,
 *  and the block batch still applies.
 *
 *  Errors propagate exactly as the standalone writers throw them
 *  (EgressConcurrentWriteError, EgressStateCorruptError,
 *  EgressBlockCorruptError) — the whole transaction rolls back. */

import { foldCommitment, egressUsageAppend, type EgressUsageEvent } from "./egress-usage.js";
import type { SqliteDatabase } from "./driver.js";
import type { EgressBlockOp } from "./egress-block.js";
import { egressBlockAppendBody } from "./egress-block.js";
import type { EgressOp, EgressViewRow } from "./egress-state.js";
import { egressAppendTurnBody, EgressConcurrentWriteError } from "./egress-state.js";

/** The block-plane half of a fold write, ready to append: the diffed block
 *  ops plus the kstate residual sidecar to store with them. */
export interface EgressFoldBlockWrite {
    ops: EgressBlockOp[];
    kstateJson: string | null;
    usage?: EgressFoldUsage;
    /** First BC2 turn after a cold load, including an empty diff. */
    restoredBlockSeq?: number;
}

export interface EgressFoldUsage {
    readonly sessionId: string;
    readonly baseSeq: number;
    readonly blockSeq: number;
    readonly commitments: readonly string[];
    readonly events: readonly EgressUsageEvent[];
}

// A measured BC2 fold carries the usage observations of exactly its births.
// Validate both clocks under the same writer lock. The ordinary flow guard
// still compares the prepare cursor with the actual egress_flow frontier.
function verifyUsage(db: SqliteDatabase, sid: string, base: number, ops: EgressBlockOp[], batch: EgressFoldUsage) {
    const { events, blockSeq } = batch;
    const births = ops.filter(op => op.type === "I");
    if (batch.sessionId !== sid || batch.baseSeq !== base || !events.length ||
        events.length > 128 || batch.commitments.length !== events.length || births.length !== events.length) throw new Error("Unpaired fold usage");
    const cursor = db.prepare("SELECT COALESCE(MAX(op_seq),0) AS n FROM egress_block_flow WHERE session_id=?")
        .get(sid) as { n: number };
    if (blockSeq !== cursor.n) throw new Error("Stale block cursor");
    for (const [i, event] of events.entries()) {
        const { blockId, snapshot } = births[i];
        const p = event.payload as { bid?: unknown; S?: unknown; at?: unknown; sigma?: unknown } | null;
        if (event.type !== "F" || !p || p.bid !== blockId || event.at !== p.at ||
            !Number.isSafeInteger(event.at) || p.at !== snapshot.createdAt ||
            !Number.isSafeInteger(p.S) || p.S !== snapshot.compressedTokens ||
            typeof snapshot.summaryText !== "string" || p.sigma !== Math.ceil(snapshot.summaryText.length / 4) ||
            foldCommitment(snapshot.summaryText, snapshot) !== batch.commitments[i])
            throw new Error("Mismatched fold usage");
    }
}

/** One transaction, both planes: the message batch (`ops`, may be empty)
 *  followed by the block batch (`block`, null or empty ops = nothing to do).
 *  `guard.baseSeq` is the op_seq the caller's message view was at — same
 *  contract as egressAppendTurn. Returns the stamped message view the tables
 *  now hold (same as egressAppendTurn). */
export function egressAppendFoldTurn(
    db: SqliteDatabase,
    sessionId: string,
    ops: EgressOp[],
    nowMs: number,
    guard: { baseSeq: number },
    block: EgressFoldBlockWrite | null,
): EgressViewRow[] {
    return db.transaction(() => {
        if (block?.restoredBlockSeq !== undefined) {
            const cursor = db.prepare("SELECT COALESCE(MAX(op_seq),0) AS n FROM egress_block_flow WHERE session_id=?")
                .get(sessionId) as { n: number };
            if (block.restoredBlockSeq !== cursor.n)
                throw new EgressConcurrentWriteError(sessionId, block.restoredBlockSeq, cursor.n);
        }
        if (block?.usage) verifyUsage(db, sessionId, guard.baseSeq, block.ops, block.usage);
        const stamped = egressAppendTurnBody(db, sessionId, ops, nowMs, guard);
        if (block !== null && block.ops.length > 0) {
            egressBlockAppendBody(db, sessionId, block.ops, block.kstateJson, nowMs);
        }
        // Nested transactions are savepoints on every supported driver.
        // Never publish just the message/block half on a usage failure.
        if (block?.usage) egressUsageAppend(db, sessionId, block.usage.events);
        return stamped;
    });
}
