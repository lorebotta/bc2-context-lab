import { snapshotPrices, type VersionedPrices } from "../compression/usage-cost.js";
import { remotePolicy, type RemoteConsent } from "../security/memory-policy.js";
import { createHash } from "node:crypto";
import { applyEstimateCalibration, currentCalibrationFactor, type WireProtocol } from "../../util.js";
import { inspectBudget, type Limits } from "./context-budget.js";

export interface Deployment {
    endpoint: string;
    pricesUsdPerMillion?: Readonly<VersionedPrices>;
    remoteConsent?: RemoteConsent;
    model: string;
    revision: string;
    wire: WireProtocol;
    window: number;
    maxInput: number;
    maxOutput: number;
    margin: number;
    count: (body: string) => { upper: number; revision?: string; textEstimate?: number; textOnly?: true } | null;
    calibration?: Parameters<typeof currentCalibrationFactor>[0] & { origin: string; revision: string };
}
const fields = {
    openai: ["max_completion_tokens", "max_tokens"],
    responses: ["max_output_tokens"],
    anthropic: ["max_tokens"],
    google: ["maxOutputTokens"],
};
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const record = (o: unknown): o is Record<string, unknown> => !!o && typeof o === "object" && !Array.isArray(o);

function reservation(d: Deployment, request: Record<string, unknown>) {
    // Protobuf JSON permits both field spellings. Reject ambiguous forms
    // before defaulting to the deployment maximum.
    if (Object.hasOwn(request, "maxOutputTokens")) return null;
    const snake = Object.hasOwn(request, "generation_config");
    if (snake && (d.wire !== "google" || Object.hasOwn(request, "generationConfig"))) return null;
    const generation = snake ? request.generation_config : request.generationConfig;
    if (generation !== undefined && !record(generation)) return null;
    const entries = Object.entries(request).filter(([k]) =>
        ["max_tokens", "max_output_tokens", "max_completion_tokens"].includes(k),
    );
    if (generation) {
        for (const name of ["maxOutputTokens", "max_output_tokens"]) {
            if (Object.hasOwn(generation, name)) entries.push(["maxOutputTokens", generation[name]]);
        }
    }
    if (entries.length === 0) return d.maxOutput;
    const [field, value] = entries[0];
    if (entries.length !== 1 || !fields[d.wire].includes(field) || !positive(value) || value > d.maxOutput) return null;
    return value;
}

interface Sample {
    digest: string;
    billed: number;
    ratio: number;
}
type Binding = { session: object; max?: number };
type Reading = {
    tokenizer: string;
    input: number;
    limits: Limits;
    deployment: symbol;
    protocol: WireProtocol;
    model: string;
    prices?: Readonly<VersionedPrices>;
    authorize?: () => boolean;
    forecast: number;
    observe?: (billed: number) => void;
};

// Text-only usage is opt-in. The host must attest that its estimate covers
// only text in the exact serialized request. Never retain the underlying body.
// Only an observed identical request can raise the final transport floor.
// Cross-body learning is advisory and only sizes an already-required shrink.
function learn(
    samples: WeakMap<object, Sample[]>,
    binding: Binding,
    digest: string,
    estimate: number,
    reading: Reading,
) {
    const { session, max } = binding;
    const ring = samples.get(session) ?? [];
    for (const s of ring) if (s.digest === digest) reading.input = Math.max(reading.input, s.billed);
    reading.forecast = reading.input;
    const ratios = ring.map((s) => s.ratio);
    if (ratios.length >= 2 && Math.max(...ratios) <= 2 * Math.min(...ratios)) {
        const mean = ratios.reduce((sum, n) => sum + n, 0) / ratios.length;
        const factor = Math.min(4, mean, max ?? 4);
        const predicted = Math.ceil(estimate * factor);
        if (positive(predicted)) reading.forecast = Math.max(reading.forecast, predicted);
    }
    let used = false;
    reading.observe = (billed) => {
        if (used) return;
        used = true;
        const ratio = billed / estimate;
        if (!positive(billed) || ratio < 0.2 || ratio > 5) return;
        // Re-read on settlement: concurrent sends may have captured the
        // same old ring, but must never overwrite one another's receipts.
        samples.set(session, [...(samples.get(session) ?? []).slice(-2), { digest, billed, ratio }]);
    };
}

export function deploymentMeter(profiles: readonly Deployment[]) {
    const pathModels = new Map<string, string>();
    const routes = new Map<
        string,
        Deployment & { permit?: ReturnType<typeof remotePolicy>; identity: symbol; samples: WeakMap<object, Sample[]> }
    >();
    if (profiles.length > 256) throw new Error("BUDGET_EXCEEDED");
    const key = (endpoint: string, model: string) => JSON.stringify([endpoint, model]);
    let priceVersion: string | undefined;
    for (const profile of profiles) {
        let p: Deployment;
        let url: URL;
        try {
            p = { ...profile };
            if (p.pricesUsdPerMillion !== undefined) {
                p.pricesUsdPerMillion = snapshotPrices(p.pricesUsdPerMillion, priceVersion);
                priceVersion = p.pricesUsdPerMillion.version;
            }
            url = new URL(p.endpoint);
        } catch {
            throw new Error("PROVIDER_LIMIT");
        }
        const local = url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
        const id = key(p.endpoint, p.model);
        const native = /^\/v1(?:beta)?\/models\/([A-Za-z0-9._-]+):(generateContent|streamGenerateContent)$/.exec(
            url.pathname,
        );
        if (native) {
            if (p.wire !== "google" || native[1] !== p.model) throw new Error("PROVIDER_LIMIT");
            pathModels.set(p.endpoint, native[1]);
        }
        if (
            (!local && url.protocol !== "https:") ||
            url.username ||
            url.password ||
            url.href !== p.endpoint ||
            (url.search && !(native?.[2] === "streamGenerateContent" && url.search === "?alt=sse")) ||
            url.hash ||
            !p.model ||
            !p.revision ||
            !Object.hasOwn(fields, p.wire) ||
            routes.has(id) ||
            !positive(p.maxOutput) ||
            !positive(p.maxInput) ||
            !inspectBudget(1, { ...p, output: 1 }) ||
            typeof p.count !== "function"
        )
            throw new Error("PROVIDER_LIMIT");
        const route = {
            ...p,
            identity: Symbol(),
            permit: local ? undefined : remotePolicy(p.remoteConsent),
            samples: new WeakMap<object, Sample[]>(),
            calibration: p.calibration && Object.freeze({ ...p.calibration }),
        };
        routes.set(id, Object.freeze(route));
    }
    function measure(endpoint: string, body: string, binding?: Binding): Reading | null {
        try {
            if (Buffer.byteLength(body) > 32 * 1024 ** 2) return null;
            const req: unknown = JSON.parse(body);
            if (!record(req) || JSON.stringify(req) !== body) return null;
            const model = Object.hasOwn(req, "model") ? req.model : pathModels.get(endpoint);
            if (typeof model !== "string") return null;
            const d = routes.get(key(endpoint, model));
            if (!d) return null;
            const output = reservation(d, req);
            if (output === null) return null;
            const reading = d.count(body);
            if (!reading) return null;
            const { upper, revision } = reading;
            if (!positive(upper) || (revision !== undefined && revision !== d.revision)) return null;
            let input = upper;
            const c = d.calibration?.revision === d.revision && d.calibration.calibratedEstimateModel === model
                ? d.calibration
                : undefined;
            const textOnly = binding && reading.textOnly === true;
            const textEstimate = c || textOnly ? reading.textEstimate : undefined;
            if (c && positive(textEstimate)) {
                const k = currentCalibrationFactor(c, model);
                input = Math.max(
                    input,
                    Math.ceil(applyEstimateCalibration(textEstimate, k, c.origin, endpoint)),
                );
            }
            const { window, maxInput, maxOutput, margin } = d;
            const limits = { window, maxInput, maxOutput, margin, output };
            if (!inspectBudget(input, limits)) return null;
            const result: Reading = {
                tokenizer: d.revision,
                input,
                limits,
                deployment: d.identity,
                protocol: d.wire,
                model,
                forecast: input,
            };
            if (d.pricesUsdPerMillion) result.prices = d.pricesUsdPerMillion;
            const permit = d.permit;
            if (permit) result.authorize = () => permit(req);
            if (binding && textOnly && positive(textEstimate) && textEstimate >= 2000) {
                learn(
                    d.samples,
                    binding,
                    createHash("sha256").update(body).digest("hex"),
                    textEstimate,
                    result,
                );
            }
            return result;
        } catch {
            return null;
        }
    }
    // A grant for any profile on this exact URL permits DNS for its host.
    // The final send separately requires the specific model's live grant.
    function canResolve(endpoint: string): boolean {
        for (const route of routes.values()) {
            if (route.endpoint === endpoint && (!route.permit || route.permit())) return true;
        }
        return false;
    }
    function pin(endpoint: string, model: string) {
        const d = routes.get(key(endpoint, model));
        return d && Object.freeze({ identity: d.identity, permit: d.permit });
    }
    return Object.assign(measure, { canResolve, pin });
}
