import {
    createContextOrchestrator,
    createByteBpeCounter,
    compareContextRuns,
    openContextIndex,
    openRepositoryIndex,
    restoreContextIndex,
} from "billion-context/bc2";

type NotAny<T> = 0 extends 1 & T ? never : true;
const checked: [
    NotAny<typeof createContextOrchestrator>,
    NotAny<typeof createByteBpeCounter>,
    NotAny<typeof compareContextRuns>,
    NotAny<typeof openContextIndex>,
    NotAny<typeof openRepositoryIndex>,
    NotAny<typeof restoreContextIndex>,
] = [true, true, true, true, true, true];

const index = openContextIndex({
    authorize: () => null,
    async readSource(scope, originRef, signal) {
        const session: string = scope.sessionId;
        const ref: string = originRef;
        const cancelled: boolean = signal.aborted;
        return null;
    },
});
const result = await index.search({ query: "example", mode: "adaptive" });
if (result.ok) {
    const sha: string = result.value[0].sha256;
    // @ts-expect-error a reference is not an unverified source payload
    result.value[0].bytes;
} else {
    const retryable: boolean = result.retryable;
    // @ts-expect-error failed searches return no payload
    result.value;
}
const backup = await index.backup("private");
if (backup.ok) {
    const version: 1 = backup.value.schema;
    const digest: string = backup.value.sha256;
}
// @ts-expect-error a caller cannot override scope
index.search({ query: "example", scopeId: "other" });
// @ts-expect-error no remote mode
index.search({ query: "example", mode: "remote" });
// @ts-expect-error no write access through MCP
index.connectMcp().ingest({ originRef: "x" });
index.close();
