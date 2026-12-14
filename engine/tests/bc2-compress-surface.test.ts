import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import {
    ACP_STATUS_OPEN as so, ACP_STATUS_CLOSE as sc, ACP_SEARCH_OPEN as qo, ACP_SEARCH_CLOSE as qc,
    ACP_TEXT_OPEN as co, ACP_TEXT_CLOSE as cc, ACP_DECOMPRESS_OPEN as ro, ACP_DECOMPRESS_CLOSE as rc,
    parseCompressInput, extractResponsesTextTriggers as extract,
} from "../src/compress-tool.ts";

const status = so + sc;

test("Responses text calls keep their source order, arguments and surrounding Unicode bytes", () => {
    const input = "前 " + ro + " b4 " + rc + "🦀" + qo + "x" + qc + status + co + "r" + cc + status + "\r\n";
    const { clean, calls } = extract(input);
    assert.deepEqual(calls.map(c => [c.name, c.arguments]), [
        ["decompress", "b4"], ["search_context", "x"], ["acp_status", "{}"], ["compress", "r"], ["acp_status", "{}"],
    ]);
    assert.equal(clean, "前 🦀\r\n");
    assert.equal(new Set(calls.map(c => c.callId)).size, 5);
});

test("a complete tag inside a quoted search argument stays data, and removed spans cannot assemble another call", () => {
    const json = JSON.stringify({ query: co + "literal" + cc });
    const nested = extract(qo + json + qc);
    assert.deepEqual(nested.calls.map(c => [c.name, c.arguments]), [["search_context", json]]);
    const split = extract(so.slice(0, 3) + co + "first" + cc + so.slice(3) + sc);
    assert.deepEqual(split.calls.map(c => c.name), ["compress"]);
    assert.equal(split.clean, status);
});

test("quoted closing markers in JSON cannot split a payload or turn its contents into calls", () => {
    for (const prefix of ["", '"', "\\", '\\"', "前\n", "🦀"]) {
        const query = prefix + qc + status + co + "literal" + cc + qc;
        const raw = JSON.stringify({ query });
        const result = extract("a" + qo + " " + raw + qc + "b" + status);
        assert.deepEqual(result.calls.map(c => [c.name, c.arguments]), [["search_context", raw], ["acp_status", "{}"]]);
        assert.equal(result.clean, "ab");
        const partial = qo + raw.slice(0, -2);
        assert.deepEqual(extract(partial), { clean: partial, calls: [] });
    }
});

test("two extractions during the same clock tick do not alias their call IDs", t => {
    t.mock.method(Date, "now", () => 1712345678901);
    const first = extract(status).calls[0].callId;
    const second = extract(status).calls[0].callId;
    assert.notEqual(first, second);
    assert.match(first, /^call_text_[A-Za-z0-9_-]{1,54}$/);
});

test("Responses preserve incomplete tags, skip empty payloads and advance over repeated partial opens", () => {
    const missing = qo.repeat(32_000);
    const raw = missing + co + "  " + cc + status + ro + "tail";
    const out = runInNewContext("extract(raw)", { extract, raw }, { timeout: 2000 });
    assert.ok(out.clean === missing + ro + "tail");
    assert.deepEqual(out.calls.map((c: { name: string }) => c.name), ["acp_status"]);
});

test("escaped line separators recover the same summary in object, JSON and fenced tool arguments", () => {
    for (const sep of ["\\n", "\\r\\n"]) {
        const input = { content: "m00001–m00002 example" + sep + "folded text" };
        const target = parseCompressInput(input, undefined, { quiet: true });
        assert.equal(target.ranges.length, 1);
        for (const raw of [JSON.stringify(input), JSON.stringify(JSON.stringify(input)),
            "```json\n" + JSON.stringify(input) + "\n```"])
            assert.deepEqual(parseCompressInput(raw, undefined, { quiet: true }).ranges, target.ranges);
    }
});

test("serialized arguments with a real newline or no valid range are never rewritten as a new call", () => {
    const parse = (content: string) => parseCompressInput(JSON.stringify({ content }), undefined, { quiet: true });
    assert.equal(parse("m00001–m00002 topic\nsource\\ntext").ranges[0]?.summary, "source\\ntext");
    assert.deepEqual(parse("no message refs\\nsource").ranges, []);
});
