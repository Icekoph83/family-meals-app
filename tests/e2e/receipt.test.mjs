// Browser tests: receipts are read right away by the receipt function (faked here), and retried when the app opens.
import test from "node:test";
import assert from "node:assert/strict";
import { startApp, PNG } from "./harness.mjs";
import { household } from "./fixtures.mjs";

const text = async (loc) => (await loc.innerText()).replace(/\s+/g, " ");
function withList() {
  const d = household(), week = Object.values(d.meals)[0].week;
  d.shoplist = { s1: { name: "black beans", buy: "3 cans black beans", week, kind: "recipe", order: 1, section: "Pantry", have: false, checked: true } };
  return d;
}
const receiptCard = (page) => page.locator(".card", { has: page.locator(".day", { hasText: /^Receipt$/ }) });

test("sending a receipt: photo saved, then read right away, with the result shown", async () => {
  const app = await startApp({ data: withList(), rc: (b) => b.action === "process"
    ? { delay: 700, ok: true, status: "done", result: "3 matched. Short: black beans 2 of 3 (Sat bake adjusted)." } : { ok: true, processed: [] } });
  try {
    await app.tab("Groceries");
    const c = receiptCard(app.page);
    await c.locator("button", { hasText: "Add a receipt" }).click();
    await c.locator("input[type=file]").setInputFiles([{ name: "r.png", mimeType: "image/png", buffer: PNG }]);
    await c.locator("button", { hasText: "Send to Claude" }).click();
    await app.page.waitForTimeout(500);
    assert.match(await text(receiptCard(app.page)), /Claude is reading the receipt/);
    await app.page.waitForTimeout(1200);
    const proc = app.calls.rc.find((b) => b.action === "process");
    const reqs = app.data("requests");
    assert.ok(proc && reqs[proc.id], "read the request that was just sent");
    assert.deepEqual(reqs[proc.id].payload.files, [app.calls.photos[0]]);
    assert.match(await text(receiptCard(app.page)), /Receipt read: 3 matched\. Short: black beans 2 of 3/);
    await receiptCard(app.page).locator("button", { hasText: /^OK$/ }).click();
    assert.doesNotMatch(await text(receiptCard(app.page)), /Receipt read/);
    assert.deepEqual(app.errors, []);
  } finally { await app.close(); }
});

test("a receipt left waiting is read when the app opens, and emailed receipts are checked", async () => {
  const d = household();
  d.requests = { waiting1: { type: "receipt", label: "Check the receipt", payload: { week: "x", text: "HT receipt" }, status: "pending", by: "jake", ts: Date.now() - 3600e3 } };
  const app = await startApp({ data: d, rc: (b) => b.action === "process" ? { ok: true, status: "done", result: "12 matched." } : { ok: true, processed: [] } });
  try {
    await app.page.waitForTimeout(4500);
    assert.deepEqual(app.calls.rc.map((b) => b.action).sort(), ["inbox", "process"]);
    assert.equal(app.calls.rc.find((b) => b.action === "process").id, "waiting1");
  } finally { await app.close(); }
});

test("if Claude can't read it now, the receipt waits with a Read it now button", async () => {
  const d = withList();
  d.requests = { w2: { type: "receipt", label: "Check the receipt", payload: { text: "x" }, status: "pending", by: "jake", ts: Date.now() - 3600e3 } };
  const app = await startApp({ data: d, rc: (b) => b.action === "process" ? { status: 503, body: { error: "no_credit" } } : { ok: true, processed: [] } });
  try {
    await app.page.waitForTimeout(4500);
    await app.tab("Groceries");
    const t = await text(receiptCard(app.page));
    assert.match(t, /out of credit, so the receipt is waiting/);
    assert.match(t, /Read it now/);
  } finally { await app.close(); }
});
