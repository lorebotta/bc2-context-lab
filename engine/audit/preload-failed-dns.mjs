// Optional fixture for the reserved, deliberately nonexistent URL in #1688.
// Use with preload-local.mjs. Never query an external resolver in this test.
if (process.env.NODE_TEST_CONTEXT) {
    const fetch = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = async (input, init) => {
        if (input !== "http://bili-does-not-exist.invalid/x" || init?.method !== "GET") return fetch(input, init);
        attempts++;
        const cause = Object.assign(new Error("getaddrinfo ENOTFOUND bili-does-not-exist.invalid"), {
            code: "ENOTFOUND", syscall: "getaddrinfo", hostname: "bili-does-not-exist.invalid",
        });
        throw new TypeError("fetch failed", { cause });
    };
    process.on("exit", () => {
        if (attempts) console.error("SIMULATED_DNS_FAILURES", attempts);
    });
}
