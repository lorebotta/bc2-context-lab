import type { SqliteDatabase } from "../../storage/driver.ts";
import { hostPins, type packLimits } from "../retrieval/evidence-pack.ts";
import { eventReader } from "../retrieval/source-page.ts";
import { fail, opaque, type ContextHost, type Membership } from "../security/scope-isolation.ts";
import { revision, sourceChunks } from "./episodic.ts";
import { parseEvidence, evidenceLabel } from "./procedural.ts";
import { record, type Original } from "./semantic.ts";

const roles = ["failureOutput", "failure", "proposal", "successOutput", "success"] as const;
type Reference = Readonly<{ originRef: string; sha256: string }>;
export type ExperienceEvidence = Readonly<
    {
        version: string;
        commit: string;
        environment: string;
        status: "verified" | "regressed" | "disabled";
    } & Record<(typeof roles)[number], Reference>
>;
const digest = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const commit = (s: unknown) => typeof s === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(s);
const time = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function snapshot(value: ExperienceEvidence | null) {
    if (value === null) fail("SCOPE_DENIED");
    record(value, ["version", "commit", "environment", "status", ...roles]);
    if (value.status !== "verified") fail("SCOPE_DENIED");
    const { version, commit: head, environment } = value;
    if (!opaque(version) || !commit(head) || !digest(environment)) fail("INTEGRITY_ERROR");
    const refs = roles.map((role) => {
        const item = value[role];
        record(item, ["originRef", "sha256"]);
        const { originRef, sha256 } = item;
        if (!opaque(originRef) || !digest(sha256)) fail("INTEGRITY_ERROR");
        return { originRef, sha256 };
    });
    return { version, head, environment, refs };
}

// Only the host can attest the latest outcome. Both test receipts must
// identify the same regression test and its complete, separate output.
function checkLesson(id: string, host: ReturnType<typeof snapshot>, sources: Original[]) {
    const [before, red, idea, after, green] = sources;
    const run = ["command", "testSha256", "completedAt", "exitCode", "observed", "outputSha256"];
    const failure = parseEvidence(red, run);
    const proposal = parseEvidence(idea, [
        "id",
        "version",
        "failureSha256",
        "hypothesis",
        "lesson",
        "expected",
        "expiresAt",
    ]);
    const success = parseEvidence(green, [...run, "proposalSha256"]);
    const { completedAt } = success;
    const { expiresAt } = proposal;
    if (
        !commit(failure.commit) ||
        failure.commit === host.head ||
        proposal.commit !== failure.commit ||
        success.commit !== host.head ||
        [failure, proposal, success].some((s) => s.environment !== host.environment) ||
        !evidenceLabel(failure.command) ||
        success.command !== failure.command ||
        !digest(failure.testSha256) ||
        success.testSha256 !== failure.testSha256 ||
        !time(failure.completedAt) ||
        !time(completedAt) ||
        failure.completedAt >= completedAt ||
        !time(expiresAt) ||
        completedAt >= expiresAt ||
        typeof failure.exitCode !== "number" ||
        !Number.isInteger(failure.exitCode) ||
        failure.exitCode < 1 ||
        failure.exitCode > 255 ||
        success.exitCode !== 0 ||
        proposal.id !== id ||
        proposal.version !== host.version ||
        proposal.failureSha256 !== red.sha256 ||
        success.proposalSha256 !== idea.sha256 ||
        failure.outputSha256 !== before.sha256 ||
        success.outputSha256 !== after.sha256 ||
        !evidenceLabel(proposal.hypothesis) ||
        !evidenceLabel(proposal.lesson) ||
        !evidenceLabel(proposal.expected) ||
        !evidenceLabel(failure.observed) ||
        success.observed !== proposal.expected
    )
        fail("INTEGRITY_ERROR");
    const failed = before.bytes.toString("utf8").split(/\r?\n/);
    const passed = after.bytes.toString("utf8").split(/\r?\n/);
    if (
        !failed.includes(failure.observed) ||
        failed.includes(proposal.expected) ||
        !passed.includes(proposal.expected) ||
        passed.includes(failure.observed)
    )
        fail("INTEGRITY_ERROR");
    return { failure, proposal, success, completedAt, expiresAt };
}

export async function recallLesson(
    db: SqliteDatabase,
    scope: Membership,
    rev: number,
    id: string,
    limits: ReturnType<typeof packLimits>,
    resolve: NonNullable<ContextHost["localExperience"]>,
    pins: ContextHost["pinnedRefs"],
    fetch: (origin: string) => Promise<Original>,
    guard: () => void,
) {
    function current() {
        guard();
        if (revision(db, scope) !== rev) fail("STALE_REVISION");
    }
    function check() {
        current();
        if (hostPins(pins, scope, rev).length) fail("SCOPE_DENIED");
        current();
        const value = snapshot(resolve(scope, id, rev));
        current();
        return value;
    }
    const host = check();
    let previous = 0;
    for (const ref of host.refs) {
        const [row] = sourceChunks(db, scope, ref.originRef);
        if (row.eventHash !== ref.sha256 || row.seq <= previous) fail("INTEGRITY_ERROR");
        previous = row.seq;
    }
    function stillVerified() {
        if (JSON.stringify(check()) !== JSON.stringify(host)) fail("INTEGRITY_ERROR");
    }
    const read = eventReader(db, scope, rev, fetch, stillVerified);
    const sources = [];
    for (const ref of host.refs) sources.push(await read(ref.originRef, ref.sha256));
    const { failure, proposal, success, completedAt, expiresAt } = checkLesson(
        id,
        host,
        sources.map((s) => s.event),
    );
    function recheck() {
        stillVerified();
        const now = Date.now();
        if (now < completedAt || now >= expiresAt) fail("INTEGRITY_ERROR");
    }
    recheck();
    const data = {
        authority: "data",
        requiresApproval: true,
        revision: rev,
        failure,
        proposal,
        success,
        supports: sources.map((s) => s.support),
    };
    const json = JSON.stringify(data).replace(/[<>&]/g, (c) => "\\u00" + c.charCodeAt(0).toString(16));
    const bytes = Buffer.byteLength(json);
    if (bytes > limits.maxBytes) fail("BUDGET_EXCEEDED");
    const tokens = limits.meter(json);
    if (tokens.upper > limits.maxTokens) fail("BUDGET_EXCEEDED");
    limits.recheck();
    recheck();
    for (const ref of host.refs) await read(ref.originRef, ref.sha256);
    limits.recheck();
    recheck();
    return { json, bytes, tokens };
}
