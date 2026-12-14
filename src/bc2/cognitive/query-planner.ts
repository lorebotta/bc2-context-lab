import { queryIntent } from "../retrieval/rank-fusion.ts";
import { fail } from "../security/scope-isolation.ts";
import { safeForContext } from "../security/memory-policy.ts";

export interface PlanRequest {
    query: string;
    format?: "literal" | "list";
    limit?: number;
    revision: number;
    maxBytes?: number;
    maxTokens: number;
}

// A plain query is always one literal, even if it happens to contain
// punctuation, conjunctions or newlines. Expansion is explicit and bounded.
export function planQueries({ query, format = "literal", limit = 20 }: PlanRequest) {
    if (format !== "literal" && format !== "list") fail("SCOPE_DENIED");
    if (typeof query !== "string" || query.length > 1546 || !Number.isInteger(limit) || limit < 1 || limit > 20)
        fail("BUDGET_EXCEEDED");
    if (/\p{Cs}/u.test(query) || query.includes("\0") || !safeForContext(query)) fail("SCOPE_DENIED");
    const rows = format === "list" ? query.split(/\r?\n/) : [query];
    if (rows.length > 3) fail("BUDGET_EXCEEDED");
    const distinct = new Map<string, number[]>();
    for (const [i, row] of rows.entries()) {
        if (format === "list" && (!row.startsWith("- ") || row.includes("\r"))) fail("SCOPE_DENIED");
        const literal = format === "list" ? row.slice(2) : row;
        if (literal.length > 512) fail("BUDGET_EXCEEDED");
        if (!/[\p{L}\p{N}]/u.test(literal)) fail(format === "list" ? "SCOPE_DENIED" : "NO_MATCH");
        if (!safeForContext(literal)) fail("SCOPE_DENIED");
        const positions = distinct.get(literal) ?? [];
        positions.push(i + 1);
        distinct.set(literal, positions);
    }
    const steps = Array.from(distinct, ([literal, lines]) => ({ literal, lines, intent: queryIntent(literal) }));
    return { limit, steps };
}
