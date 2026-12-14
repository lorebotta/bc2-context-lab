import type { EmbeddingCache } from "../compression/cache-optimizer.ts";
import type { LocalCompaction } from "../compression/local-summaries.ts";
import type { LocalClaims } from "../memory/claim-groups.ts";
import type { ExperienceEvidence } from "../memory/experience.ts";
import type { ProcedureEvidence } from "../memory/procedural.ts";
import type { ProjectHost } from "../memory/project.ts";
import type { LocalReranker } from "../retrieval/reranker.ts";
import type { LiteralCache } from "../retrieval/literal-cache.ts";
import type { LocalEmbedding } from "../retrieval/vector-index.ts";
import { safeForContext } from "./memory-policy.ts";

type Action =
    | "repo"
    | "open"
    | "rerank"
    | "embed"
    | "cache"
    | "persist"
    | "export"
    | "restore"
    | "ingest"
    | "index"
    | "search"
    | "compact"
    | "render"
    | "consolidate"
    | "claims"
    | "history"
    | "retain"
    | "recall"
    | "procedure"
    | "experience"
    | "project"
    | "plan"
    | "aggregate"
    | "worker"
    | "bookmark"
    | "pack"
    | "mcp"
    | "load"
    | "status"
    | "delete";
export interface Membership {
    readonly principalId: string;
    readonly scopeId: string;
    readonly sessionId: string;
    readonly version: number;
}
export interface ForgetPreview {
    readonly originRef: string;
    readonly revision: number;
    readonly chunks: number;
}
export interface ContextHost {
    readonly localConsolidation?: "exact";
    readonly localClaims?: LocalClaims;
    readonly localClaimArchive?: { readonly version: string };
    localExperience?(scope: Membership, id: string, revision: number): ExperienceEvidence | null;
    localProcedure?(scope: Membership, id: string, revision: number): ProcedureEvidence | null;
    readonly requireProcedureOutput?: boolean;
    readonly localProject?: ProjectHost;
    readonly localQueryPlanning?: boolean;
    readonly localAggregation?: boolean;
    localEvidenceBudget?(scope: Membership, revision: number): Readonly<{
        deployment: symbol;
        request: string;
        tokenizer: string;
        maxTokens: number;
    }> | null;
    readonly localCompaction?: LocalCompaction;
    readonly localTypos?: boolean;
    readonly localProximity?: boolean;
    readonly localElisions?: boolean;
    pinnedRefs?(scope: Membership, revision: number): readonly string[];
    readonly localTokenizer?: {
        readonly revision: string;
        count(text: string): { revision: string; upper: number } | null;
    };
    readonly localReranker?: LocalReranker;
    readonly localEmbeddingCache?: EmbeddingCache;
    readonly localLiteralCache?: LiteralCache;
    readonly localEmbedding?: LocalEmbedding;
    // Explicit administrative confirmation. Invalidate any obsolete backup
    // grants before returning true. Never callable from a model tool.
    confirmForget?(scope: Membership, preview: ForgetPreview): boolean;
    // Trusted application ports only. A grant covers the whole named session.
    authorize(action: Action): Membership | null;
    readSource(
        scope: Membership,
        originRef: string,
        signal: AbortSignal,
    ): Promise<{
        scopeId: string;
        sessionId: string;
        originRef: string;
        seq: number;
        occurredAt: number;
        visibility: "indexable" | "restricted" | "excluded";
        bytes: Uint8Array;
    } | null>;
}
type Fault =
    | "SCOPE_DENIED"
    | "SOURCE_GONE"
    | "INTEGRITY_ERROR"
    | "NO_MATCH"
    | "CANCELLED"
    | "BUDGET_EXCEEDED"
    | "STALE_REVISION"
    | "INDEX_DEGRADED";
class IndexFault extends Error {
    readonly code: Fault;
    constructor(code: Fault) {
        super(code);
        this.code = code;
    }
}
export function fail(code: Fault): never {
    throw new IndexFault(code);
}
export function failure(err: unknown) {
    const code: Fault = err instanceof IndexFault ? err.code : "INTEGRITY_ERROR";
    return { ok: false as const, code, retryable: code === "STALE_REVISION" || code === "INDEX_DEGRADED" };
}
export function opaque(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value) && safeForContext(value);
}
export function pinGrant(host: Pick<ContextHost, "authorize">) {
    try {
        const auth = host.authorize.bind(host);
        const first = auth("open");
        if (!first) fail("SCOPE_DENIED");
        const { principalId, scopeId, sessionId, version } = first;
        if (
            !opaque(principalId) ||
            !opaque(scopeId) ||
            !opaque(sessionId) ||
            !Number.isSafeInteger(version) ||
            version < 1
        )
            fail("SCOPE_DENIED");
        const scope = Object.freeze({ principalId, scopeId, sessionId, version });
        function check(...actions: Action[]) {
            for (const action of actions) {
                try {
                    const current = auth(action);
                    if (
                        current &&
                        current.version === version &&
                        current.principalId === principalId &&
                        current.scopeId === scopeId &&
                        current.sessionId === sessionId
                    )
                        continue;
                } catch {
                    /* Suppress private diagnostics. */
                }
                fail("SCOPE_DENIED");
            }
        }
        return { scope, check };
    } catch {
        fail("SCOPE_DENIED");
    }
}
export function isolate(host: ContextHost) {
    const { scope, check } = pinGrant(host);
    try {
        const read = host.readSource.bind(host);
        const confirmation = host.confirmForget?.bind(host);
        function confirm(token: ForgetPreview) {
            try {
                if (confirmation?.(scope, token) === true) return;
            } catch {
                /* private details */
            }
            fail("SCOPE_DENIED");
        }
        return { scope, check, read, confirm };
    } catch {
        fail("SCOPE_DENIED");
    }
}
