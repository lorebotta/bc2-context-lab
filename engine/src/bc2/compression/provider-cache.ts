import { UsageCost, type VersionedPrices } from "./usage-cost.js";
import { createHash } from "node:crypto";
import type { WireProtocol } from "../../util.js";

export interface ProviderCacheGrant {
    // Opaque identity owned by an authenticated host, never by the wire.
    currentScope(): object | null;
}
export interface CacheReceipt {
    total: number;
    reportedCached: number | null;
    creation?: number;
    output?: number;
    protocol?: string;
    model?: string;
}
type Prefix = {
    credential?: string;
    tools: string;
    system: string;
    envelope: string;
    history: string;
    length: number;
    count: number;
};
type Change =
    | "first"
    | "credentialChanged"
    | "toolsChanged"
    | "systemChanged"
    | "envelopeChanged"
    | "historyChanged"
    | "identical"
    | "append"
    | "unsupported";
const hash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const tools = new Set(["tools", "functions", "tool_choice", "toolConfig", "tool_config", "function_call"]);
const system = new Set(["instructions", "system", "systemInstruction", "system_instruction"]);

// The transport accepts only a JSON.stringify round trip. Compare all
// non-history fields (including order) and the serialized array through
// the last complete old element. A partial number is never an append.
function compare(
    body: string,
    wire: WireProtocol,
    old?: Prefix,
    credential?: string,
): { change: Change; next?: Prefix } {
    if (Buffer.byteLength(body) > 8 * 1024 ** 2) return { change: "unsupported" };
    const input = JSON.parse(body);
    const field = wire === "google" ? "contents" : wire === "responses" ? "input" : "messages";
    const items = input[field];
    if (!Array.isArray(items) || !items.length || items.length > 8192) return { change: "unsupported" };
    const head = { ...input, [field]: null };
    const keys = Object.keys(head);
    const part = (fields: Set<string>) =>
        hash(JSON.stringify(keys.filter((k) => fields.has(k)).map((k) => [k, head[k]])));
    const instructions = items.flatMap((item: unknown, index: number) => {
        if (!item || typeof item !== "object" || !("role" in item)) return [];
        return item.role === "developer" || item.role === "system" ? [[index, item]] : [];
    });
    const serialized = JSON.stringify(items);
    const length = serialized.length - 1;
    const next = {
        credential,
        tools: part(tools),
        system: hash(JSON.stringify([part(system), instructions])),
        envelope: hash(JSON.stringify(head)),
        history: hash(serialized.slice(0, length)),
        length,
        count: items.length,
    };
    let change: Change;
    if (!old) change = "first";
    else if (old.credential !== next.credential) change = "credentialChanged";
    else if (old.tools !== next.tools) change = "toolsChanged";
    else if (old.system !== next.system) change = "systemChanged";
    else if (old.envelope !== next.envelope) change = "envelopeChanged";
    else if (old.history === next.history) change = "identical";
    else if (
        next.count > old.count &&
        serialized[old.length] === "," &&
        hash(serialized.slice(0, old.length)) === old.history
    )
        change = "append";
    else change = "historyChanged";
    return { change, next };
}
const tokens = (n: number) => Number.isSafeInteger(n) && n >= 0;
const add = (a: number, b: number) => Math.min(Number.MAX_SAFE_INTEGER, a + b);

// Diagnostic only, per orchestrator. Never cache requests or responses.
// Admission is tied to actual main dispatch, before any response arrives.
// A stable prefix and a provider-reported cache read are independent.
export class ProviderCacheMetrics {
    #grant: object | null = null;
    #read: () => object | null;
    #history = new WeakMap<object, Map<symbol, Prefix>>();
    #cost = new UsageCost();
    #counts = {
        firstTextSamples: 0,
        firstTextMicros: 0,
        firstTextMaxMicros: 0,
        attempts: 0,
        first: 0,
        credentialChanged: 0,
        toolsChanged: 0,
        systemChanged: 0,
        envelopeChanged: 0,
        historyChanged: 0,
        identical: 0,
        append: 0,
        unsupported: 0,
        receipts: 0,
        inputTokens: 0,
        readReports: 0,
        readHits: 0,
        inputWithReadReport: 0,
        readTokens: 0,
        writeReports: 0,
        writeTokens: 0,
        stableReadReports: 0,
        stableReadHits: 0,
    };
    constructor(host: ProviderCacheGrant) {
        try {
            this.#read = host.currentScope.bind(host);
            const first = this.#read();
            if (first && typeof first === "object") this.#grant = first;
        } catch {
            throw new Error("SCOPE_DENIED");
        }
        if (!this.#grant) throw new Error("SCOPE_DENIED");
    }
    authorized() {
        if (!this.#grant) return false;
        try {
            if (this.#read() === this.#grant) return true;
        } catch {
            /* an unavailable grant retires this observer */
        }
        this.#grant = null;
        this.#history = new WeakMap();
        return false;
    }
    dispatch(
        session: object,
        deployment: symbol,
        wire: WireProtocol,
        model: string,
        body: string,
        credential?: string,
        prices?: Readonly<VersionedPrices>,
    ) {
        if (!this.#grant) return;
        const table = this.#history.get(session) ?? new Map<symbol, Prefix>();
        const c = this.#counts;
        c.attempts = add(c.attempts, 1);
        let change: Change;
        try {
            const result = compare(body, wire, table.get(deployment), credential);
            change = result.change;
            if (result.next) table.set(deployment, result.next);
            else table.delete(deployment);
        } catch {
            table.delete(deployment);
            change = "unsupported";
        }
        this.#history.set(session, table);
        c[change] = add(c[change], 1);
        const stable = change === "append" || change === "identical";
        let settled = false;
        const started = performance.now();
        let elapsed: number | undefined;
        const firstText = (protocol: WireProtocol) => {
            if (!settled && protocol === wire && elapsed === undefined)
                elapsed = Math.max(0, Math.round((performance.now() - started) * 1000));
        };
        const report = (sample: CacheReceipt) => {
            if (settled) return;
            settled = true;
            if (
                !this.authorized() ||
                sample.protocol !== wire ||
                (sample.model !== undefined && sample.model !== model)
            )
                return;
            const { total, reportedCached: read, creation: write } = sample;
            if (
                !tokens(total) ||
                !total ||
                (read !== null && !tokens(read)) ||
                (write !== undefined && !tokens(write)) ||
                (read ?? 0) + (write ?? 0) > total
            )
                return;
            if (elapsed !== undefined && tokens(elapsed)) {
                c.firstTextSamples = add(c.firstTextSamples, 1);
                c.firstTextMicros = add(c.firstTextMicros, elapsed);
                c.firstTextMaxMicros = Math.max(c.firstTextMaxMicros, elapsed);
            }
            const { output } = sample;
            if (
                prices &&
                read !== null &&
                output !== undefined &&
                tokens(output) &&
                (wire !== "anthropic" || write !== undefined)
            )
                this.#cost.record(prices, total, read, write ?? 0, output);
            c.receipts = add(c.receipts, 1);
            c.inputTokens = add(c.inputTokens, total);
            if (read !== null) {
                c.readReports = add(c.readReports, 1);
                c.inputWithReadReport = add(c.inputWithReadReport, total);
                c.readTokens = add(c.readTokens, read);
                if (read > 0) c.readHits = add(c.readHits, 1);
                if (stable) {
                    c.stableReadReports = add(c.stableReadReports, 1);
                    if (read > 0) c.stableReadHits = add(c.stableReadHits, 1);
                }
            }
            if (write !== undefined) {
                c.writeReports = add(c.writeReports, 1);
                c.writeTokens = add(c.writeTokens, write);
            }
        };
        return { report, firstText };
    }
    get cost() {
        return this.authorized() ? this.#cost.snapshot : undefined;
    }
    get snapshot() {
        return this.authorized() ? Object.freeze({ ...this.#counts }) : undefined;
    }
}
