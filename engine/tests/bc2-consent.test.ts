import { strict as assert } from "node:assert";
import test from "node:test";
import { createContextOrchestrator } from "../src/index.js";
import type { Deployment } from "../src/bc2/cognitive/deployment-meter.js";
import { underPreflightBudget } from "../src/bc2/wire-budget.js";
import { withFetchTransport } from "../src/fetch-transport.js";
import { fetchWithTimeout, _liveUpstreamTimersForTest } from "../src/fetch-util.js";

const endpoint = "https://provider.invalid/v1/responses";
const profile: Deployment = {
    endpoint,
    model: "fixture",
    revision: "r1",
    wire: "responses",
    window: 20000,
    maxInput: 18000,
    maxOutput: 512,
    margin: 20,
    count: () => ({ upper: 100 }),
};
const wire = (input: unknown) => JSON.stringify({ model: "fixture", input });
const raw = wire("not confidential");
async function send(body: string | null = raw, url = endpoint) {
    const r = await fetchWithTimeout(url, { method: body === null ? "GET" : "POST", body });
    try {
        return await r.response.text();
    } finally {
        r.clearTimer();
    }
}
const refused = { code: "SCOPE_DENIED", message: "SCOPE_DENIED" };

test("remote requests require live versioned host consent on each send, including summary calls", async () => {
    const sent: string[] = [];
    let version: string | null = "approval-v1";
    const remoteConsent = { version: "approval-v1", currentVersion: () => version };
    const accepted = createContextOrchestrator([{ ...profile, remoteConsent }]);
    const localOnly = createContextOrchestrator([profile]);
    const invalid = createContextOrchestrator([
        {
            ...profile,
            remoteConsent: {
                version: "v1",
                currentVersion: async () => {
                    throw new Error("PRIVATE_ASYNC");
                },
            } as unknown as typeof remoteConsent,
        },
    ]);
    const before = _liveUpstreamTimersForTest();
    await withFetchTransport(
        async (_, opts) => {
            sent.push(String(opts.body));
            return new Response("ok");
        },
        async () => {
            await assert.rejects(
                invalid.run(() => send()),
                refused,
            );
            await assert.rejects(
                localOnly.run(() => send()),
                refused,
            );
            await assert.rejects(
                localOnly.run(() => send(null)),
                refused,
            );
            await assert.rejects(
                localOnly.run(() => send(wire({ remoteAllowed: true, consent: "approval-v1" }))),
                refused,
            );
            await accepted.run(async () => {
                assert.equal(await send(), "ok");
                version = null;
                await assert.rejects(send(), refused);
                version = "approval-v2";
                remoteConsent.version = version;
                await assert.rejects(
                    underPreflightBudget(() => send()),
                    refused,
                );
                version = "approval-v1";
                assert.equal(await underPreflightBudget(() => send()), "ok");
            });
            // Unscoped upstream fetches retain their default behavior.
            assert.equal(await send(), "ok");
        },
    );
    assert.equal(_liveUpstreamTimersForTest(), before);
    assert.deepEqual(sent, [raw, raw, raw]);
});

test("remote consent is profile specific and failures do not expose callback text", async () => {
    const other = endpoint + "/alternate";
    let sends = 0;
    const remoteConsent = { version: "v1", currentVersion: () => "v1" };
    const broken = {
        version: "v1",
        currentVersion: (): string => {
            throw new Error("PRIVATE_CALLBACK");
        },
    };
    const app = createContextOrchestrator([
        { ...profile, remoteConsent },
        { ...profile, model: "other" },
        { ...profile, endpoint: other, remoteConsent: broken },
    ]);
    await withFetchTransport(
        async () => {
            sends++;
            return new Response("ok");
        },
        () =>
            app.run(async () => {
                await assert.rejects(send(raw.replace("fixture", "other")), refused);
                await assert.rejects(send(raw, other), refused);
                assert.equal(await send(), "ok");
            }),
    );
    assert.equal(sends, 1);
});

test("secret canaries are refused before remote transport without rewriting benign JSON", async () => {
    const sent: string[] = [];
    const remoteConsent = { version: "v1", currentVersion: () => "v1" };
    const app = createContextOrchestrator([{ ...profile, remoteConsent }]);
    const canary = "PRIVATE_CANARY_1092837465";
    const cases = [
        "Authorization: Bearer " + canary,
        "-----BEGIN OPENSSH PRIVATE KEY-----\n" + canary,
        [{ type: "function_call", arguments: JSON.stringify({ password: canary }) }],
        { data: { api_key: canary } },
        { data: { clientSecret: canary } },
        { text: "sk-" + canary },
        { text: "ghp_" + canary.replaceAll("_", "") + "abcdefghijklmno" },
        { text: "eyJ" + "k".repeat(12) + ".abcd.efgh" },
        { text: "eyJ" + "k".repeat(513) + ".abcd.efgh" },
        { text: "eyJ" + "k".repeat(12) + "." + "b".repeat(4097) + ".efgh" },
        { text: "eyJ".repeat(200) + ".abcd.efgh" },
        { ["sk-" + canary]: true },
    ];
    const safe = wire([{ type: "text", text: "Check token counts in JSON. 你好" }]);
    await withFetchTransport(
        async (_, opts) => {
            sent.push(String(opts.body));
            return new Response("ok");
        },
        () =>
            app.run(async () => {
                for (const input of cases) await assert.rejects(send(wire(input)), refused);
                await assert.rejects(
                    underPreflightBudget(() => send(wire(cases[0]))),
                    refused,
                );
                assert.equal(await send(safe), "ok");
            }),
    );
    assert.deepEqual(sent, [safe]);
});

test("consent limits input depth and count while preserving normal code identifiers", async () => {
    const remoteConsent = { version: "v1", currentVersion: () => "v1" };
    for (const version of ["", "v1\n", "a".repeat(129)]) {
        assert.throws(
            () => createContextOrchestrator([{ ...profile, remoteConsent: { ...remoteConsent, version } }]),
            /SCOPE_DENIED/,
        );
    }
    const app = createContextOrchestrator([{ ...profile, remoteConsent }]);
    let calls = 0;
    await withFetchTransport(
        async () => {
            calls++;
            return new Response("ok");
        },
        () =>
            app.run(async () => {
                const deep = Array.from({ length: 65 }).reduce<unknown>((inner) => [inner], "data");
                await assert.rejects(send(wire(deep)), refused);
                await assert.rejects(send(wire(Array(200001).fill(0))), refused);
                assert.equal(await send(wire("task-completion and disk-allocation metrics")), "ok");
                assert.equal(calls, 1);
            }),
    );
});

test("consent is checked after the final counter, not only when the profile is registered", async () => {
    let grant: string | null = "v1";
    const remoteConsent = { version: "v1", currentVersion: () => grant };
    const app = createContextOrchestrator([
        {
            ...profile,
            remoteConsent,
            count() {
                grant = null;
                return { upper: 100 };
            },
        },
    ]);
    await withFetchTransport(
        async () => {
            throw new Error("transport must not start");
        },
        () => app.run(() => assert.rejects(send(), refused)),
    );
});

test("consent cannot transfer to redirects or accept an invalid host grant", async () => {
    const remoteConsent = { version: "v1", currentVersion: () => "v1" };
    const app = createContextOrchestrator([{ ...profile, remoteConsent }]);
    let calls = 0;
    await withFetchTransport(
        async (_, opts) => {
            calls++;
            assert.equal(opts.redirect, "manual");
            return new Response(null, { status: 307, headers: { location: "https://other.invalid" } });
        },
        () =>
            app.run(async () => {
                const r = await fetchWithTimeout(endpoint, { method: "POST", body: raw, redirect: "follow" }, 1000);
                r.clearTimer();
                assert.equal(r.response.status, 307);
            }),
    );
    assert.equal(calls, 1);
    for (const grant of [
        null,
        {},
        1,
        {
            get version() {
                throw new Error("PRIVATE_DETAIL");
            },
        },
    ])
        assert.throws(() => createContextOrchestrator([{ ...profile, remoteConsent: grant as unknown as typeof remoteConsent }]), {
            message: "SCOPE_DENIED",
        });
});

test("consent covers exactly the bytes passed to transport despite a mutable caller buffer", async () => {
    const body = Buffer.from(raw);
    const remoteConsent = {
        version: "v1",
        currentVersion() {
            body.write("sk-PRIVATE_TEST", raw.indexOf("not confidential"));
            return this.version;
        },
    };
    const app = createContextOrchestrator([{ ...profile, remoteConsent }]);
    let received = "";
    await withFetchTransport(
        async (_, opts) => {
            received = String(opts.body);
            return new Response("ok");
        },
        () =>
            app.run(async () => {
                const r = await fetchWithTimeout(endpoint, { method: "POST", body });
                r.clearTimer();
                await r.response.text();
            }),
    );
    assert.notEqual(body.toString(), raw);
    assert.equal(received, raw);
});
