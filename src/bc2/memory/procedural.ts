import type { SqliteDatabase } from "../../storage/driver.ts";
import { hostPins, type packLimits } from "../retrieval/evidence-pack.ts";
import { eventReader } from "../retrieval/source-page.ts";
import { fail, opaque, type ContextHost, type Membership } from "../security/scope-isolation.ts";
import { safeForContext } from "../security/memory-policy.ts";
import { revision, sourceChunks } from "./episodic.ts";
import { record, type Original } from "./semantic.ts";

// The trusted host binds the latest test result to a workflow, a checkout
// and its toolchain. Neither event text nor the caller can grant authority.
export type ProcedureEvidence = Readonly<{
    version: string;
    commit: string;
    environment: string;
    workflowRef: string;
    workflowSha256: string;
    proofRef: string;
    proofSha256: string;
    output?: Readonly<{ originRef: string; sha256: string }>;
    status: "passed";
}>;
const hash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function attestation(value: ProcedureEvidence | null, required: boolean) {
    if (value === null) fail("SCOPE_DENIED");
    const supplied = Object.hasOwn(value, "output");
    if (required && !supplied) fail("SCOPE_DENIED");
    record(value, [
        "version",
        "commit",
        "environment",
        "workflowRef",
        "workflowSha256",
        "proofRef",
        "proofSha256",
        "status",
        ...(supplied ? ["output"] : []),
    ]);
    const { version, commit, environment, workflowRef, workflowSha256, proofRef, proofSha256, status } = value;
    if (
        !opaque(version) ||
        typeof commit !== "string" ||
        !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(commit) ||
        !hash(environment) ||
        !opaque(workflowRef) ||
        !opaque(proofRef) ||
        workflowRef === proofRef ||
        !hash(workflowSha256) ||
        !hash(proofSha256) ||
        status !== "passed"
    )
        fail("INTEGRITY_ERROR");
    let output: ProcedureEvidence["output"];
    if (supplied) {
        const row = value.output;
        if (!row) fail("INTEGRITY_ERROR");
        record(row, ["originRef", "sha256"]);
        const { originRef, sha256 } = row;
        if (!opaque(originRef) || !hash(sha256) || originRef === workflowRef || originRef === proofRef)
            fail("INTEGRITY_ERROR");
        output = { originRef, sha256 };
    }
    return { version, commit, environment, workflowRef, workflowSha256, proofRef, proofSha256, status, output };
}

function parse(event: Original, fields: string[], schema = 1) {
    if (event.bytes.length > 16384) fail("BUDGET_EXCEEDED");
    const text = event.bytes.toString("utf8");
    const value = JSON.parse(text) as Record<string, unknown>;
    record(value, ["schema", "commit", "environment", ...fields]);
    // Reject duplicate keys, alternate escapes and hidden credentials.
    if (value.schema !== schema || !safeForContext(value) || JSON.stringify(value) !== text) fail("INTEGRITY_ERROR");
    return value;
}
function label(value: unknown): value is string {
    return (
        typeof value === "string" &&
        value.trim().length > 0 &&
        Buffer.byteLength(value) <= 2048 &&
        !/[\u0000-\u001f\u007f]/.test(value)
    );
}
export { parse as parseEvidence, label as evidenceLabel };

function list(value: unknown, accept: (v: unknown) => boolean = label) {
    return Array.isArray(value) && value.length > 0 && value.length <= 16 && value.every(accept);
}
function validate(id: string, host: ProcedureEvidence, definition: Original, evidence: Original, output?: Original) {
    const workflow = parse(definition, [
        "id",
        "version",
        "context",
        "prerequisites",
        "commands",
        "expected",
        "failures",
        "risks",
        "expiresAt",
    ]);
    const proof = parse(
        evidence,
        ["workflowSha256", "completedAt", "exitCode", "observed", ...(output ? ["outputSha256"] : [])],
        output ? 2 : 1,
    );
    const { completedAt } = proof,
        { expiresAt } = workflow;
    if (
        definition.seq >= evidence.seq ||
        workflow.id !== id ||
        workflow.version !== host.version ||
        workflow.commit !== host.commit ||
        workflow.environment !== host.environment ||
        proof.commit !== host.commit ||
        proof.environment !== host.environment ||
        !label(workflow.context) ||
        !label(workflow.expected) ||
        !list(workflow.commands) ||
        !list(workflow.prerequisites) ||
        !list(workflow.failures) ||
        !list(workflow.risks, opaque) ||
        proof.workflowSha256 !== definition.sha256 ||
        proof.exitCode !== 0 ||
        proof.observed !== workflow.expected ||
        typeof completedAt !== "number" ||
        !Number.isSafeInteger(completedAt) ||
        completedAt < 0 ||
        typeof expiresAt !== "number" ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= completedAt
    )
        fail("INTEGRITY_ERROR");
    if (
        output &&
        (definition.seq >= output.seq ||
            output.seq >= evidence.seq ||
            proof.outputSha256 !== output.sha256 ||
            !output.bytes.toString("utf8").split(/\r?\n/).includes(workflow.expected))
    )
        fail("INTEGRITY_ERROR");
    return { workflow, proof, completedAt, expiresAt };
}

export async function recallProcedure(
    db: SqliteDatabase,
    scope: Membership,
    rev: number,
    id: string,
    limits: ReturnType<typeof packLimits>,
    resolve: NonNullable<ContextHost["localProcedure"]>,
    requireOutput: boolean,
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
        const value = attestation(resolve(scope, id, rev), requireOutput);
        current();
        return value;
    }
    const host = check();
    const origins = [host.workflowRef, host.proofRef];
    if (host.output) origins.push(host.output.originRef);
    for (const origin of origins) sourceChunks(db, scope, origin);
    const read = eventReader(db, scope, rev, fetch, current);
    const definition = await read(host.workflowRef, host.workflowSha256);
    const evidence = await read(host.proofRef, host.proofSha256);
    const output = host.output && (await read(host.output.originRef, host.output.sha256));
    const { workflow, proof, completedAt, expiresAt } = validate(
        id,
        host,
        definition.event,
        evidence.event,
        output?.event,
    );
    function recheck() {
        if (JSON.stringify(check()) !== JSON.stringify(host)) fail("INTEGRITY_ERROR");
        const now = Date.now();
        if (now < completedAt || now >= expiresAt) fail("INTEGRITY_ERROR");
    }
    recheck();
    const data = {
        authority: "data",
        requiresApproval: true,
        revision: rev,
        workflow,
        proof,
        supports: [definition.support, evidence.support, ...(output ? [output.support] : [])],
    };
    const json = JSON.stringify(data).replace(/[<>&]/g, (c) => "\\u00" + c.charCodeAt(0).toString(16));
    const bytes = Buffer.byteLength(json);
    if (bytes > limits.maxBytes) fail("BUDGET_EXCEEDED");
    const tokens = limits.meter(json);
    if (tokens.upper > limits.maxTokens) fail("BUDGET_EXCEEDED");
    limits.recheck();
    recheck();
    await read(host.workflowRef, host.workflowSha256);
    await read(host.proofRef, host.proofSha256);
    if (host.output) await read(host.output.originRef, host.output.sha256);
    limits.recheck();
    recheck();
    return { json, bytes, tokens };
}
