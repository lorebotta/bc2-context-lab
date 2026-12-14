import { bookmarkReceipt } from "../retrieval/source-page.js";
import { fail, opaque, type Membership } from "../security/scope-isolation.js";
import { record, type Annotation, type Entry } from "./semantic.js";
import { conflicts } from "./conflict-resolver.js";

export type Dates = { asOf: number; knownAt: number };
export type Change = {
    originRef: string;
    sha256: string;
    recordedAt: number;
    action: "assert" | "transition" | "retract";
    target: number | null;
};

export function historySnapshot(rows: readonly Change[]) {
    if (!Array.isArray(rows)) fail("INTEGRITY_ERROR");
    if (rows.length > 20) fail("BUDGET_EXCEEDED");
    const seen = new Set<string>();
    const copy: Change[] = [];
    let last = 0;
    for (let i = 0; i < rows.length; i++) {
        const row = Object.getOwnPropertyDescriptor(rows, i)?.value as Change;
        record(row, ["originRef", "sha256", "recordedAt", "action", "target"]);
        const { originRef, sha256, recordedAt, action, target } = row;
        if (
            !opaque(originRef) ||
            seen.has(originRef) ||
            typeof sha256 !== "string" ||
            !/^[a-f0-9]{64}$/.test(sha256) ||
            !Number.isSafeInteger(recordedAt) ||
            recordedAt < last ||
            !["assert", "transition", "retract"].includes(action) ||
            (action === "assert" ? target !== null : target === null || !Number.isSafeInteger(target) || target <= 0)
        )
            fail("INTEGRITY_ERROR");
        copy.push({ originRef, sha256, recordedAt, action, target });
        last = recordedAt;
        seen.add(originRef);
    }
    return copy;
}

// Apply the transaction-time prefix to a fresh projection. A later
// withdrawal does not reopen a predecessor whose end was already attested.
export function projectHistory(
    scope: Membership,
    version: string,
    revision: number,
    entries: Entry[],
    changes: Change[],
    dates: Dates,
) {
    function support({ event, ref }: Entry, recordedAt: number) {
        return {
            seq: event.seq,
            occurredAt: event.occurredAt,
            recordedAt,
            ...bookmarkReceipt(scope, { ref, startByte: 0, endByte: event.bytes.length }, event.bytes, revision),
        };
    }
    type Receipt = ReturnType<typeof support>;
    type Fact = {
        claim: Annotation;
        text: string;
        support: Receipt;
        closedBy?: Receipt;
        replaces?: Receipt;
    };
    const ledger = new Map<number, Fact>();
    const withdrawals: { target: number; support: Receipt }[] = [];
    let prior = 0;
    for (const [i, entry] of entries.entries()) {
        const { event, claim } = entry;
        const { action, recordedAt, target, sha256 } = changes[i];
        if (event.seq <= prior || event.sha256 !== sha256) fail("INTEGRITY_ERROR");
        prior = event.seq;
        const receipt = support(entry, recordedAt);
        const previous = target !== null ? ledger.get(target) : undefined;
        if (target !== null && (!previous || previous.closedBy)) fail("INTEGRITY_ERROR");
        if (action === "retract") {
            if (claim || target === null) fail("INTEGRITY_ERROR");
            withdrawals.push({ target, support: receipt });
            ledger.delete(target);
            continue;
        }
        if (!claim) fail("INTEGRITY_ERROR");
        if (previous) {
            const old = previous.claim;
            if (
                !old.validity ||
                !claim.validity ||
                claim.validity.from < old.validity.from ||
                old.source !== claim.source ||
                !old.exclusive ||
                !claim.exclusive ||
                old.negative ||
                claim.negative ||
                !conflicts(old, claim)
            )
                fail("INTEGRITY_ERROR");
            if (old.validity.from === claim.validity.from) ledger.delete(previous.support.seq);
            else {
                previous.claim = {
                    ...old,
                    validity: { from: old.validity.from, until: claim.validity.from },
                };
                previous.closedBy = receipt;
            }
        }
        ledger.set(event.seq, {
            claim,
            text: event.bytes.toString("utf8"),
            support: receipt,
            replaces: previous?.support,
        });
    }
    const rows = [...ledger.values()];
    const valid = rows.filter(
        ({ claim: { validity: v } }) => v && dates.asOf >= v.from && (v.until === null || dates.asOf < v.until),
    );
    function view({ claim, text, support, replaces, closedBy }: Fact) {
        const edges = valid.filter((other) => conflicts(claim, other.claim)).map((other) => other.support.seq);
        return {
            status: edges.length ? "disputed" : "candidate",
            kind: claim.kind,
            validity: claim.validity,
            conflicts: edges,
            text,
            support,
            replaces,
            closedBy,
        };
    }
    return {
        authority: "data",
        revision,
        version,
        ...dates,
        facts: valid.map(view),
        unknown: rows.filter(({ claim }) => !claim.validity).map(view),
        withdrawals,
    };
}
