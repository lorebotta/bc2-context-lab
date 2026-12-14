import { createHash } from "node:crypto";
import { inContextScope } from "./bc2/wire-budget.js";
import { log } from "./logger.js";

// Config is reloaded on the request path. Retain only fixed-size digests and
// keep BC2 diagnostics independent of the legacy warning history.
export class ConfigWarnings {
    private readonly scoped = new Set<string>();
    private readonly legacy = new Set<string>();

    warn(safeMessage: string, legacyMessage: () => string, legacySignature?: string): void {
        const scoped = inContextScope();
        const seen = scoped ? this.scoped : this.legacy;
        const message = scoped ? safeMessage : legacyMessage();
        const signature = scoped ? safeMessage : legacySignature ?? message;
        const digest = createHash("sha256").update(signature).digest("hex");
        if (seen.has(digest)) return;
        if (seen.size >= 128) seen.delete(seen.values().next().value!);
        seen.add(digest);
        log("warn", message);
    }

    clear(): void {
        this.scoped.clear();
        this.legacy.clear();
    }
}
