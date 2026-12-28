// Browser tests: Ask and the other live Claude features answer right away through the ask function (faked here).
import test from "node:test";
import assert from "node:assert/strict";
import { startApp } from "./harness.mjs";
import { household } from "./fixtures.mjs";

const text = async (loc) => (await loc.innerText()).replace(/\s+/g, " ");
const openAsk = async (app) => { await app.page.locator("#bmore").click(); await app.page.waitForTimeout(300); await app.page.locator("#msheet .tab[data-t=ask]").click(); await app.page.waitForTimeout(400); };
// The rules check sends JSON calls (quick tier); answer them with "no violations".
const fake = (answer) => (b) => b.json ? { json: { violations: [] } } : { text: answer, truncated: false };

test("Ask answers right away and saves the answer for both phones", async () => {
  const app = await startApp({ data: household(), ask: fake("Yes. Make the rice the night before and Wednesday is ready in 20 minutes.") });
  try {
    await openAsk(app);
    const v = app.page.locator("#view, main").first();
    assert.doesNotMatch(await text(app.page.locator("body")), /replies are not instant/);
    await app.page.locator("textarea").last().fill("Can Wednesday be ready faster?");
    await app.page.locator("button", { hasText: /^Ask$/ }).click();
    await app.page.waitForTimeout(1500);
    const q = app.calls.ask.find((b) => !b.json);
    assert.ok(q, "asked Claude");
    assert.match(q.input, /Question: Can Wednesday be ready faster\?/);
    assert.match(q.input, /Pantry:/);
    const chat = Object.values(app.data("chat"));
    assert.equal(chat.length, 1);
    assert.match(chat[0].a, /ready in 20 minutes/);
    assert.equal(chat[0].change, undefined);
    assert.match(await text(v), /ready in 20 minutes/);
    assert.deepEqual(app.errors, []);
  } finally { await app.close(); }
});

test("a request to change the plan is answered now and flagged for the change", async () => {
  const app = await startApp({ data: household(), ask: fake("CHANGE REQUESTED\nSwapping Tuesday and Thursday dinners. This will be made in the app shortly.") });
  try {
    await openAsk(app);
    await app.page.locator("textarea").last().fill("Swap Tuesday and Thursday");
    await app.page.locator("button", { hasText: /^Ask$/ }).click();
    await app.page.waitForTimeout(1500);
    const rec = Object.values(app.data("chat"))[0];
    assert.equal(rec.change, "pending");
    assert.doesNotMatch(rec.a, /CHANGE REQUESTED/);
    assert.match(await text(app.page.locator("body")), /Claude will make this change in the app within the hour/);
  } finally { await app.close(); }
});

test("when Claude is out of credit, Ask says so instead of hanging", async () => {
  const app = await startApp({ data: household(), ask: () => ({ status: 503, body: { error: "no_credit" } }) });
  try {
    await openAsk(app);
    await app.page.locator("textarea").last().fill("Anything quick tonight?");
    await app.page.locator("button", { hasText: /^Ask$/ }).click();
    await app.page.waitForTimeout(1200);
    assert.equal(Object.keys(app.data("chat") || {}).length, 0);
    assert.match(await text(app.page.locator("body")), /didn't go through \(no_credit\)/);
    assert.ok(await app.page.locator("button", { hasText: /^Ask$/ }).isEnabled());
  } finally { await app.close(); }
});
