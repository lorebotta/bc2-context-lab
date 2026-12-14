/** Client config and the launcher's JSON maps historically truncate fractions.
 *  A count below one token or outside the safe integer range is unusable. */
export function launcherTokenCount(value: unknown): number | undefined {
    if (typeof value !== "number") return undefined;
    const count = Math.floor(value);
    return count > 0 && Number.isSafeInteger(count) ? count : undefined;
}

export function parseLauncherLimits(raw: string | undefined): Record<string, number> {
    if (!raw) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return {};
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const limits = new Map<string, number>();
    for (const [id, value] of Object.entries(parsed)) {
        const count = launcherTokenCount(value);
        if (count !== undefined) limits.set(id, count);
    }
    // Create own data properties even for model names like "__proto__".
    return Object.fromEntries(limits);
}
