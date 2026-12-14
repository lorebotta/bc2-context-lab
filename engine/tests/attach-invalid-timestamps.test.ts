import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { noteColdLoad, _resetAttachHeartbeatForTest } from "../src/attach-heartbeat.ts";
import { setLogCapture } from "../src/logger.ts";
import { logRequestCost, _resetSlowSessionWarnedForTest } from "../src/server/request-cost.ts";

function setup(t: TestContext): string[] {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-11-09T00:00:00Z") });
    _resetAttachHeartbeatForTest(1_000);
    const messages: string[] = [];
    setLogCapture((_level, message) => messages.push(message));
    t.after(() => {
        _resetAttachHeartbeatForTest();
        setLogCapture(null);
        t.mock.timers.reset();
    });
    return messages;
}

test("opaque session names stay distinct without becoming cleanup instructions", (t) => {
    const messages = setup(t);
    _resetSlowSessionWarnedForTest();
    t.after(_resetSlowSessionWarnedForTest);
    const ids = ["team meeting", "team|sub:agent", "--preview", "team\nname", "a".repeat(161)];
    for (const id of ids) {
        noteColdLoad(id, "test", Date.now());
        logRequestCost((_, line) => messages.push(line), id, 1, 2000, performance.now() - 2000);
    }
    t.mock.timers.tick(1000);
    assert.equal(messages.filter(line => line.includes("slow-session:")).length, ids.length);
    assert.equal(messages.filter(line => line.includes("NO model request")).length, 0);
    assert.ok(messages.every(line => !line.includes("sessions rm") && !ids.some(id => line.includes(id))));
});

test("a silent attach reports an opaque name on one line", (t) => {
    const messages = setup(t);
    noteColdLoad("project\nsecond line", "test", Date.now());
    t.mock.timers.tick(1000);
    assert.equal(messages.length, 1);
    assert.match(messages[0]!, /NO model request/);
    assert.doesNotMatch(messages[0]!, /second line|[\r\n]/);
});

test("the passthrough placeholder never suggests removing a real session", () => {
    const messages: string[] = [];
    logRequestCost((_, line) => messages.push(line), "passthrough", null, 2000, performance.now() - 2000);
    assert.ok(messages.some(line => line.includes("slow-session:")));
    assert.ok(messages.every(line => !line.includes("sessions rm")));
});

test("invalid saved timestamps never arm a throwing heartbeat", (t) => {
    const messages = setup(t);
    for (const [index, savedAt] of [NaN, Infinity, -Infinity, 8.64e15 + 1, -8.64e15 - 1].entries()) {
        noteColdLoad(`invalid-${index}`, "test", savedAt);
    }
    assert.doesNotThrow(() => t.mock.timers.tick(2_000));
    assert.deepEqual(messages, []);
});

test("missing or invalid replacement timestamps disarm an earlier hot load", (t) => {
    const messages = setup(t);
    noteColdLoad("missing", "test", Date.now());
    noteColdLoad("missing", "test");
    noteColdLoad("invalid", "test", Date.now());
    noteColdLoad("invalid", "test", NaN);
    assert.doesNotThrow(() => t.mock.timers.tick(2_000));
    assert.deepEqual(messages, []);
});

test("a valid hot timestamp still emits one silence warning", (t) => {
    const messages = setup(t);
    noteColdLoad("valid-hot", "test", Date.now());
    t.mock.timers.tick(1_000);
    assert.equal(messages.length, 1);
    assert.match(messages[0]!, /valid-hot.*NO model request/);
    t.mock.timers.tick(1_000);
    assert.equal(messages.length, 1);
});
