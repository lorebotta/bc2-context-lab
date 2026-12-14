import { epochConfirmPending } from "../../fold-reconcile.js";
import {
    baseIdOf,
    indexToRef,
    refToIndex,
    defaultCountTokens,
    truncateLargeToolOutputs,
    type Config,
    type CompressionCore,
    type CoreMessage,
} from "acp-kernel";
import type { Prepared } from "../../server.js";
import type { EgressOpLogStore } from "../../storage/egress-record.js";
import { egressPlaneGateOn, preflightEmergencyDigestEnabled } from "../../knobs.js";
import { deploymentCapacity } from "../wire-budget.js";

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// Only a complete, single plain text message can be shortened. Never
// substitute by substring, and never enter tools, part groups or metadata.
function plain(item: unknown, wire: Prepared["protocol"]) {
    if (!record(item)) return;
    const google = wire === "google";
    const role = google && item.role === "model" ? "assistant" : item.role;
    if (role !== "user" && role !== "assistant") return;
    if (google && item.role === "assistant") return;
    const key = google ? "parts" : "content";
    if (
        Object.keys(item).some(
            (k) => k !== key && k !== "role" && !(wire === "responses" && k === "type" && item.type === "message"),
        )
    )
        return;
    const content = item[key];
    if (!google && typeof content === "string")
        return { text: content, role, replace: (text: string) => ({ ...item, content: text }) };
    if (!Array.isArray(content) || content.length !== 1 || !record(content[0])) return;
    const part = content[0];
    const type = wire === "responses" ? (role === "assistant" ? "output_text" : "input_text") : "text";
    if (
        typeof part.text !== "string" ||
        (!google && part.type !== type) ||
        Object.keys(part).some((k) => k !== "text" && (google || k !== "type"))
    )
        return;
    return { text: part.text, role, replace: (text: string) => ({ ...item, [key]: [{ ...part, text }] }) };
}

type Log = Pick<EgressOpLogStore, "egressStateView" | "egressStateMaxSeq">;

// A managed session has spent its one-shot proxy fold. Apply the kernel's
// render-only emergency clip to verified ledger copies. No compression is
// committed, no new refs are assigned and the source view stays unchanged.
export function managedEmergencyView(
    request: Prepared,
    core: CompressionCore,
    config: Config,
    endpoint: () => string,
    store: () => Log | null | undefined,
    signal: AbortSignal,
): Prepared {
    const { session, body, processedMessages, protocol } = request;
    const deadline = performance.now() + 30000;
    const expired = () => signal.aborted || performance.now() >= deadline;
    if (
        expired() ||
        request.pluginMode ||
        request.commandcode ||
        request.zed ||
        typeof body !== "string" ||
        !(session.state.stats?.compressionCount > 0)
    )
        return request;
    const before = deploymentCapacity(endpoint, body);
    if (
        !before ||
        before.fits ||
        expired() ||
        epochConfirmPending(session) ||
        !egressPlaneGateOn() ||
        !preflightEmergencyDigestEnabled()
    )
        return request;
    const ranges = request.nudge?.compressibleRanges.filter((r) => !r.dangerous).slice(0, 32);
    if (!ranges?.length) return request;
    try {
        const log = store();
        if (!log) return request;
        const seq = log.egressStateMaxSeq(session.id);
        if (!Number.isSafeInteger(seq) || seq < 1) return request;
        const revision = session.state;
        const originalMessages = request.judgeBaseline ? [...request.judgeBaseline] : request.originalMessages;
        const known = new Set(revision.blocks.map((b) => b.blockId));
        const preview = core.applyCompression({
            messages: originalMessages,
            state: revision,
            config,
            ranges: ranges.map(({ startRef, endRef }) => ({
                startRef,
                endRef,
                summary: "x".repeat(Math.max(50, config.compress.minSummaryLength)),
            })),
        });
        const allowed = new Set(
            preview.state.blocks.filter((b) => !known.has(b.blockId)).flatMap((b) => b.directMessageIds),
        );
        if (expired() || !allowed.size) return request;
        const parsed: unknown = JSON.parse(body);
        if (!record(parsed)) return request;
        const key = protocol === "google" ? "contents" : protocol === "responses" ? "input" : "messages";
        const items = parsed[key];
        if (!Array.isArray(items)) return request;
        const parts = items.map((item) => plain(item, protocol));
        const position = new Map<string, number>();
        parts.forEach((p, i) => {
            if (p) position.set(p.text, position.has(p.text) ? -1 : i);
        });
        const rows = log.egressStateView(session.id);
        const saved = new Map(rows.map((r) => [r.rid, r]));
        if (saved.size !== rows.length) return request;
        const originals = new Map<string, CoreMessage | null>();
        for (const m of originalMessages) originals.set(m.id, originals.has(m.id) ? null : m);
        const occurrences = new Map<string, number>();
        for (const m of processedMessages) {
            const base = baseIdOf(m.id);
            occurrences.set(base, (occurrences.get(base) ?? 0) + 1);
        }
        const candidates: CoreMessage[] = [];
        const index = new Map<string, number>();
        const stop = processedMessages.length - Math.max(1, config.preserveRecentMessages);
        for (let i = 0; i < stop; i++) {
            if (expired()) return request;
            const m = processedMessages[i];
            if (baseIdOf(m.id) !== m.id || occurrences.get(m.id) !== 1) continue;
            if (m.contentType !== "text" || !m.text || m.text.length <= 4000 || !allowed.has(m.id)) continue;
            const source = originals.get(m.id);
            const ref = revision.messageRefs.byRaw[m.id];
            if (
                !source?.text ||
                source.role !== m.role ||
                source.contentType !== "text" ||
                !/^m\d+$/.test(ref) ||
                revision.messageRefs.byRef[ref] !== m.id
            )
                continue;
            const rid = refToIndex(ref);
            if (!rid || indexToRef(rid) !== ref || (m.ledgerSeq !== undefined && m.ledgerSeq !== rid)) continue;
            const row = saved.get(rid);
            if (
                !row ||
                !Number.isSafeInteger(row.opSeq) ||
                row.opSeq === undefined ||
                row.opSeq < 1 ||
                row.type !== "text" ||
                row.partNum !== undefined ||
                row.role !== m.role ||
                row.opSeq > seq
            )
                continue;
            const original: unknown = JSON.parse(row.bytes);
            if (
                !record(original) ||
                original.id !== m.id ||
                original.text !== m.text ||
                original.role !== m.role ||
                original.contentType !== "text"
            )
                continue;
            const at = position.get(m.text);
            if (at === undefined || at < 0 || parts[at]?.role !== m.role || index.has(m.id)) continue;
            const prefix = /^<acp [^>]{1,256}>(m\d+)<\/acp>\n/.exec(m.text);
            if (prefix && prefix[1] !== ref) continue;
            if (m.text !== source.text && (!prefix || m.text.slice(prefix[0].length) !== source.text)) continue;
            candidates.push(m);
            index.set(m.id, at);
        }
        if (!candidates.length) return request;
        const clip = truncateLargeToolOutputs(
            candidates,
            before.forecast,
            { ...config, modelContextLimit: before.capacity },
            defaultCountTokens,
            { protectRecentMessages: 0, includeTextMessages: true },
        );
        if (expired() || !clip.truncatedCount || clip.truncatedCount > 128) return request;
        const next = items.slice();
        for (const m of clip.messages) {
            const at = index.get(m.id)!;
            next[at] = parts[at]!.replace(m.text!);
        }
        const parsedBody = { ...parsed, [key]: next };
        const rendered = JSON.stringify(parsedBody);
        const after = deploymentCapacity(endpoint, rendered);
        if (
            expired() ||
            !after?.fits ||
            after.capacity !== before.capacity ||
            after.deployment !== before.deployment ||
            after.output !== before.output ||
            after.input >= before.input ||
            session.state !== revision ||
            log.egressStateMaxSeq(session.id) !== seq
        )
            return request;
        const clipped = new Map(clip.messages.map((m) => [m.id, m]));
        return {
            ...request,
            body: rendered,
            parsedBody,
            processedMessages: processedMessages.map((m) => clipped.get(m.id) ?? m),
        };
    } catch {
        // Ambiguous identity, unavailable log or malformed projection: the
        // final wire check will refuse the original oversized request.
        return request;
    }
}
