// Trusted programmatic configuration only. A payload cannot grant consent.
// Each version is pinned when the deployment is registered. The host checks
// its current grant synchronously, including revocation, on every send.
export interface RemoteConsent {
    readonly version: string;
    currentVersion(): string | null;
}

const field =
    /^(?:api[_-]?key|x-api-key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|private[_-]?key|authorization|password|passwd)$/i;
// Conservative indicators for literal credentials in a string, including
// serialized tool arguments. Use bounded matches, no full-value copies.
const marker =
    /-----BEGIN (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY-----|\b(?:bearer|basic)\s{1,16}[A-Za-z0-9._~+\/=-]{8}|(?<![A-Za-z0-9])(?:sk|xai)-[A-Za-z0-9_-]{8}|(?:gh[pousr]_|github_pat_|gsk_|hf_|AIza)[A-Za-z0-9_-]{20}|(?:AKIA|ASIA)[A-Z0-9]{16}|\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|private[_-]?key|authorization|password|passwd)\b["']?\s{0,32}[:=]\s{0,32}["']?[^\s"']{8}/i;

// Consume each base64url run once. Retrying a long header match at every
// embedded "eyJ" is costly on large repetitive input. A sticky suffix
// check cannot skip ahead and pair unrelated runs.
function sensitive(text: string): boolean {
    if (marker.test(text)) return true;
    if (!text.includes(".")) return false;
    const header = /eyJ[A-Za-z0-9_-]{8,}/gi;
    const suffix = /\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4}/y;
    while (header.test(text)) {
        suffix.lastIndex = header.lastIndex;
        if (suffix.test(text)) return true;
    }
    return false;
}

// Input is fresh JSON.parse output from a bounded ingress or wire body.
// Stop at the first indicator, excessive nesting or excessive field count.
// This is a conservative screen, not proof that arbitrary content is public.
export function safeForContext(value: unknown): boolean {
    let remaining = 200000;
    function visit(v: unknown, depth: number): boolean {
        if (depth > 64 || --remaining < 0) return false;
        if (typeof v === "string") return !sensitive(v);
        if (!v || typeof v !== "object") return true;
        if (Array.isArray(v)) {
            if (v.length > remaining) return false;
            for (const item of v) if (!visit(item, depth + 1)) return false;
            return true;
        }
        for (const key in v) {
            if (!Object.hasOwn(v, key)) continue;
            const item = (v as Record<string, unknown>)[key];
            if (sensitive(key) || (field.test(key) && item != null && item !== "")) return false;
            if (!visit(item, depth + 1)) return false;
        }
        return true;
    }
    return visit(value, 0);
}

export function remotePolicy(consent?: RemoteConsent): (request?: object) => boolean {
    if (consent === undefined) return () => false;
    try {
        const { version, currentVersion } = consent;
        if (
            typeof version === "string" &&
            /^[a-zA-Z0-9._-]{1,128}$/.test(version) &&
            typeof currentVersion === "function"
        ) {
            return (request) => {
                try {
                    const grant: unknown = currentVersion.call(consent);
                    if (grant instanceof Promise) void grant.catch(() => {});
                    return grant === version && (request === undefined || safeForContext(request));
                } catch {
                    return false;
                }
            };
        }
    } catch {
        // Do not surface details from accessors on host configuration.
    }
    throw new Error("SCOPE_DENIED");
}
