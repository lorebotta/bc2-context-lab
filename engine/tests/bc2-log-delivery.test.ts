import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import test from "node:test";
import {
    closeLogger, configureLogger, currentSessionContext, enterSessionContext, log, setLogCapture,
} from "../src/logger.ts";
import { isMaskHostsEnabled, redactForPublish, redactSecretsInText, setMaskHostsEnabled } from "../src/log-mask.ts";
import { logHostEvent } from "../src/agent/host-log.ts";
import { defaultLogFile } from "../src/paths.ts";
import { simpleSessionLabel } from "../src/attach-heartbeat.ts";
import { rmrf } from "./tmp-rm.ts";

function intercept() {
    const descriptor = Object.getOwnPropertyDescriptor(process, "stderr")!;
    const out: string[] = [];
    Object.defineProperty(process, "stderr", {
        configurable: true, value: { write(value: unknown) { out.push(String(value)); return true; } },
    });
    return { out, restore: () => Object.defineProperty(process, "stderr", descriptor) };
}

const userInfo = "https://u:sk-" + "syntheticFixture@relay.invalid/v1?query=privateTail#fragment";
const queryURL = "https://relay.invalid/v2?token=syntheticFixture&other=privateTail#fragment";
const keys = [
    ...["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "hf_", "gsk_"].map(p => p + "syntheticFixture_0123456789-abc"),
    ...["AKIA", "ASIA"].map(p => p + "FAKE".repeat(4)),
];

test("R04: scrub whole URLs before inserting credential placeholders into public text", () => {
    const original = isMaskHostsEnabled();
    try {
        for (const enabled of [false, true]) {
            setMaskHostsEnabled(enabled);
            const once = redactForPublish(userInfo + " " + queryURL);
            assert.equal(once, "https://<private-host>/v1 https://<private-host>/v2");
            assert.equal(redactForPublish(once), once);
        }
    } finally { setMaskHostsEnabled(original); }
});

test("R04: recognized project credential shapes stay out of free text and session labels", () => {
    for (const value of keys) {
        assert.equal(redactSecretsInText("failed " + value + " request"), "failed <masked key> request");
        assert.equal(simpleSessionLabel(value), undefined);
        assert.equal(redactForPublish("path https://api.openai.com/v1/" + value), "path https://api.openai.com/v1/<masked key>");
    }
    for (const field of ["refresh_token", "client-secret", "private_key"]) {
        const data = JSON.stringify({ [field]: "syntheticFixture" });
        assert.equal(redactSecretsInText(data), JSON.stringify({ [field]: "<masked 16 chars>" }));
    }
    for (const benign of ["ghp_short", "ASIA region", "hf_hub_download", "token_count=12345678"])
        assert.equal(redactSecretsInText(benign), benign);
});

test("R04: both log destinations remove URL credentials and query tails before writing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bc2-log-urls-"));
    const file = join(dir, "proxy.log");
    const previous = process.env.XDG_STATE_HOME;
    const cap = intercept();
    try {
        process.env.XDG_STATE_HOME = dir;
        const line = [userInfo, queryURL, ...keys, "done"].join(" ");
        logHostEvent("warn", "[fixture]", line);
        configureLogger(file);
        log("warn", line);
        await closeLogger();
        for (const output of [cap.out.join(""), readFileSync(file, "utf8"), readFileSync(defaultLogFile(), "utf8")]) {
            assert.match(output, /done/);
            assert.doesNotMatch(output, /relay\.invalid|syntheticFixture|privateTail|fragment|FAKE|0123456789/);
        }
    } finally {
        cap.restore();
        if (previous === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = previous;
        await closeLogger();
        rmrf(dir);
    }
});

test("R04: scanning repeated JWT header fragments advances even with an incomplete suffix", () => {
    const prefix = "eyJ".repeat(32_000) + ".abcd.";
    const sample = "eyJabcdefgh.abcd.signature";
    const input = prefix + " " + sample + " " + sample;
    const result = runInNewContext("scrub(input)", { input, scrub: redactSecretsInText }, { timeout: 2000 });
    assert.ok(result === prefix + " <masked jwt> <masked jwt>");
});

test("R04: JWT matching agrees with the previous grammar on short synthetic inputs", () => {
    const atoms = ["", "a", "eyJ", "eyJ________", "eYJ12345678", "1234", ".", "😀", " +", "eyJeyJeyJeyJ", "-_12"];
    let seed = 41;
    for (let i = 0; i < 2500; i++) {
        let line = "";
        for (let j = 0; j < 20; j++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            line += atoms[seed % atoms.length];
        }
        const expected = line.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, "<masked jwt>");
        assert.equal(redactSecretsInText(line), expected);
    }
});

test("R04: a failed log directory emits one warning without disclosing paths or filesystem messages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bc2-log-"));
    const blocker = join(dir, "client-private-203.0.113.1");
    writeFileSync(blocker, "");
    const file = join(blocker, "sk-" + "syntheticFixture", "bili.log");
    const cap = intercept();
    const seen: string[] = [];
    setLogCapture((level, msg) => { if (level === "warn") seen.push(msg); });
    try {
        configureLogger(file);
        log("info", "survives");
        log("info", "still logging");
        const warnings = cap.out.filter(line => line.includes("unavailable"));
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /stderr-only/);
        assert.match(warnings[0], /E(?:EXIST|NOTDIR|NOENT|ACCES|PERM)/);
        assert.ok(!warnings[0].includes(dir));
        assert.doesNotMatch(warnings[0], /syntheticFixture|client-private|203\.0\.113\.1/);
        assert.ok(cap.out.some(s => s.includes("still logging")));
        assert.equal(seen.length, 1);
        assert.ok(seen[0].includes(file), "preserve the in-process diagnostic contract");
    } finally {
        setLogCapture(null);
        cap.restore();
        await closeLogger();
        rmrf(dir);
    }
});

test("R04: session attribution masks credential shapes before punctuation is normalized or truncated", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bc2-tag-"));
    const file = join(dir, "test.log");
    const cap = intercept();
    const original = isMaskHostsEnabled();
    try {
        configureLogger(file);
        for (const enabled of [true, false]) {
            setMaskHostsEnabled(enabled);
            for (const value of ["sk-" + "syntheticFixture", "Bearer syntheticFixture", "api_key=syntheticFixture",
                "x".repeat(155) + " sk-" + "syntheticFixture", "https://u:syntheticFixture@localhost/"]) {
                enterSessionContext(value);
                assert.equal(simpleSessionLabel(value), undefined);
                const tag = currentSessionContext();
                assert.ok(tag && /^[A-Za-z0-9._:-]{1,160}$/.test(tag));
                assert.doesNotMatch(tag, /syntheticFixture|sk-/);
                log("info", "credential case");
            }
        }
        enterSessionContext("203.0.113.7_task");
        assert.equal(currentSessionContext(), "203.0.113.7_task");
        assert.equal(simpleSessionLabel("203.0.113.7_task"), "203.0.113.7_task");
        setMaskHostsEnabled(true);
        enterSessionContext("203.0.113.7_task");
        assert.equal(simpleSessionLabel("203.0.113.7_task"), undefined);
        log("info", "private case");
        enterSessionContext("127.0.0.1_task");
        assert.equal(simpleSessionLabel("127.0.0.1_task"), "127.0.0.1_task");
        log("info", "local case");
        enterSessionContext("a".repeat(8192));
        assert.equal(currentSessionContext(), "redacted");
        await closeLogger();
        for (const output of [cap.out.join(""), readFileSync(file, "utf8")]) {
            assert.doesNotMatch(output, /syntheticFixture|203\.0\.113\.7/);
            assert.match(output, /\[sess=127\.0\.0\.1_task\].*local case/);
            assert.equal(output.match(/credential case/g)?.length, 10);
        }
    } finally {
        setMaskHostsEnabled(original);
        cap.restore();
        await closeLogger();
        rmrf(dir);
    }
});
