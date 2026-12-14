import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
    closeLogger, configureLogger, currentSessionContext, enterSessionContext, log, setLogCapture,
} from "../src/logger.ts";
import { isMaskHostsEnabled, setMaskHostsEnabled } from "../src/log-mask.ts";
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
