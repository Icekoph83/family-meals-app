import test from "node:test";
import assert from "node:assert/strict";
import { buildRequest, extractJson, claudeError, MODELS } from "../supabase/functions/ask/lib.ts";

test("a plain prompt becomes one user turn on the default model", () => {
  const r = buildRequest({ input: "What can we make tonight?" });
  assert.equal(r.model, MODELS.default);
  assert.deepEqual(r.messages, [{ role: "user", content: "What can we make tonight?" }]);
  assert.doesNotMatch(r.system, /JSON/);
});
test("quick tier uses the small model and json adds the JSON rule", () => {
  const r = buildRequest({ input: "check", tier: "quick", json: true });
  assert.equal(r.model, MODELS.quick);
  assert.match(r.system, /exactly one JSON value/);
});
test("turns must end on the user, and empty or huge input is refused", () => {
  assert.throws(() => buildRequest({ input: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }] }), { code: "bad_input" });
  assert.throws(() => buildRequest({ input: 5 }), { code: "bad_input" });
  assert.throws(() => buildRequest({ input: "" }), { code: "too_long" });
  assert.throws(() => buildRequest({ input: "x".repeat(200_000) }), { code: "too_long" });
});
test("images go in front of the last user turn and bad ones are refused", () => {
  const r = buildRequest({ input: "what is this", images: [{ media_type: "image/jpeg", data: "AAAA" }] });
  assert.equal(r.messages[0].content[0].type, "image");
  assert.deepEqual(r.messages[0].content[1], { type: "text", text: "what is this" });
  assert.throws(() => buildRequest({ input: "x", images: [{ media_type: "application/pdf", data: "AA" }] }), { code: "image_rejected" });
  assert.throws(() => buildRequest({ input: "x", images: Array(5).fill({ media_type: "image/png", data: "A" }) }), { code: "too_many_images" });
});
test("max_tokens is clamped", () => {
  assert.equal(buildRequest({ input: "x", max_tokens: 99999 }).max_tokens, 4000);
  assert.equal(buildRequest({ input: "x", max_tokens: 1 }).max_tokens, 200);
});
test("JSON is pulled out of fences and stray sentences, with braces inside strings", () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('Here you go: {"summary":"use {x}","ops":[]} Hope that helps.'), { summary: "use {x}", ops: [] });
  assert.deepEqual(extractJson('[{"v":"a]b"}]'), [{ v: "a]b" }]);
  assert.throws(() => extractJson("no json here"), { code: "bad_json" });
});
test("Claude errors are named", () => {
  assert.equal(claudeError(400, "Your credit balance is too low"), "no_credit");
  assert.equal(claudeError(529, "Overloaded"), "busy");
  assert.equal(claudeError(500, "x"), "claude_failed");
});
