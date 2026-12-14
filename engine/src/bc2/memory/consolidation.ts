import type { candidates, verified, verifyHit } from "./episodic.js";
import { fail } from "../security/scope-isolation.js";

type Hit = ReturnType<typeof verifyHit>;
type Row = ReturnType<typeof candidates>[number];
type Occurrence = { ref: string; nextRef?: string; seq: number; occurredAt: number };
export type RankedHit = Hit & {
    row: Row;
    receipt: Hit["receipt"] & { occurrences?: Occurrence[] };
    copies?: Row[];
};

// Only verified rows from one authorized revision are admitted here.
// A matching snippet is insufficient. Event bytes, absolute offsets,
// boundary semantics and match kind must all agree. Never merge pins.
export function groupEvents(
    hits: RankedHit[],
    originals: ReadonlyMap<string, ReturnType<typeof verified>>,
    pins: ReadonlySet<string>,
) {
    const groups = new Map<string, RankedHit>();
    const result: RankedHit[] = [];
    for (const hit of hits) {
        const { row, receipt } = hit;
        const next = receipt.boundary?.next.ref;
        if (pins.has(receipt.ref) || (next && pins.has(next))) {
            result.push(hit);
            continue;
        }
        const key = JSON.stringify([
            row.eventHash,
            hit.dedup,
            receipt.startByte,
            receipt.endByte,
            receipt.approximate,
            receipt.boundary?.startByte,
            receipt.boundary?.endByte,
        ]);
        const first = groups.get(key);
        if (!first) {
            groups.set(key, hit);
            result.push(hit);
            continue;
        }
        const a = originals.get(first.row.originRef),
            b = originals.get(row.originRef);
        if (!a || !b || !a.bytes.equals(b.bytes) || first.indexed !== hit.indexed) fail("INTEGRITY_ERROR");
        (first.copies ??= []).push(row);
    }
    for (const hit of result) {
        if (!hit.copies) continue;
        hit.receipt.occurrences = [hit.row, ...hit.copies]
            .sort((a, b) => a.seq - b.seq)
            .map(({ ref, seq, occurredAt, following }) => ({
                ref,
                seq,
                occurredAt,
                ...(following ? { nextRef: following.ref } : {}),
            }));
    }
    return result;
}
