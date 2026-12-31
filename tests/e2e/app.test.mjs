// Browser tests: the real app in headless Chromium, with made-up data and fake GitHub/Skylight/import services.
// Run: npm run test:e2e   (CHROME_PATH=/path/to/chrome to use an installed Chrome instead of Playwright's)
import test from "node:test";
import assert from "node:assert/strict";
import { startApp, PNG } from "./harness.mjs";
import { household, RECIPE } from "./fixtures.mjs";

const text = async (loc) => (await loc.innerText()).replace(/\s+/g, " ");
const importCard = (page) => page.locator(".ck-card", { has: page.locator("h2", { hasText: "Add a recipe" }) });

test("the Week tab loads tonight's dinner with no script errors", async () => {
  const app = await startApp({ data: household() });
  try {
    const body = await text(app.page.locator("body"));
    assert.match(body, /Tonight .*Bean Tacos/);
    assert.match(body, /Tomato Pasta/);
    assert.deepEqual(app.errors, []);
  } finally { await app.close(); }
});

test("Cook opens to the list, with a Tonight shortcut that opens tonight's recipe", async () => {
  const app = await startApp({ data: household() });
  try {
    await app.tab("Cook");
    const ck = app.page.locator("#ck");
    assert.equal(await ck.locator("h2", { hasText: "Add a recipe" }).count(), 1, "list is showing, not a recipe");
    assert.match(await text(ck.locator(".ck-quick")), /^Tonight Bean Tacos/);
    await ck.locator(".ck-quick").click();
    assert.match(await text(ck), /All recipes Bean Tacos/);
    assert.deepEqual(app.errors, []);
  } finally { await app.close(); }
});

test("jump buttons scroll to Add a recipe and What can we make?", async () => {
  const app = await startApp({ data: household() });
  try {
    await app.tab("Cook");
    for (const [label, id] of [["Add a recipe", "ck-import"], ["What can we make?", "ck-canmake"]]) {
      await app.page.evaluate(() => window.scrollTo(0, 0));
      await app.page.locator("#ck .ck-jump button", { hasText: label }).click();
      await app.page.waitForTimeout(700);
      const { top, atBottom } = await app.page.evaluate((i) => ({ top: document.getElementById(i).getBoundingClientRect().top,
        atBottom: window.scrollY + innerHeight >= document.documentElement.scrollHeight - 2 }), id);
      // at the top of the screen, or as far as the page can scroll (short test data)
      assert.ok(Math.abs(top - 12) < 4 || (atBottom && top > 0 && top < 900), `${label} landed at ${top}`);
    }
  } finally { await app.close(); }
});

test("What can we make? ranks saved recipes by what's in the pantry", async () => {
  const app = await startApp({ data: household() });
  try {
    await app.tab("Cook");
    await app.page.locator("#ck button", { hasText: "Check our recipes" }).click();
    await app.page.waitForTimeout(400);
    const card = await text(app.page.locator(".ck-card", { has: app.page.locator("h2", { hasText: "What can we make" }) }));
    assert.ok(card.indexOf("Saved Chili") >= 0 && card.indexOf("Saved Chili") < (card.indexOf("Lentil Soup") + 1 || Infinity), card.slice(0, 300));
  } finally { await app.close(); }
});

test("import from a link: preview, then Save adds an undated recipe", async () => {
  const app = await startApp({ data: household(), imp: { ok: true, recipe: RECIPE } });
  try {
    await app.tab("Cook");
    const c = importCard(app.page);
    await c.locator("input[type=url]").fill("https://example.com/chili");
    await c.locator("button", { hasText: /^Import$/ }).click();
    await app.page.waitForTimeout(500);
    assert.deepEqual(app.calls.imp[0], { url: "https://example.com/chili", notes: "" });
    assert.match(await text(c), /Here's how it came out.*Test Chili/);
    await c.locator("button", { hasText: "Save to recipes" }).click();
    await app.page.waitForTimeout(800);
    const saved = Object.entries(app.data("recipes")).filter(([id]) => id.startsWith("imp-test-chili"));
    assert.equal(saved.length, 1);
    assert.equal(saved[0][1].date, "");
    assert.match(await text(c), /Saved “Test Chili”/);
  } finally { await app.close(); }
});

test("import errors show Claude's reason and can be dismissed", async () => {
  const app = await startApp({ data: household(), imp: { status: 503, body: { error: "no_credit" } } });
  try {
    await app.tab("Cook");
    const c = importCard(app.page);
    await c.locator("input[type=url]").fill("https://example.com/x");
    await c.locator("button", { hasText: /^Import$/ }).click();
    await app.page.waitForTimeout(400);
    assert.match(await text(c.locator(".ck-warnbox")), /no credit yet/);
    await c.locator(".ck-warnbox button[aria-label=Dismiss]").click();
    assert.equal(await c.locator(".ck-warnbox").count(), 0);
  } finally { await app.close(); }
});

test("photos, one recipe per picture: skipped cover photo, then each recipe in turn", async () => {
  const app = await startApp({
    data: household(),
    imp: (body, n) => (n === 1 ? { status: 422, body: { error: "no_recipe_in_photos" } } : { ok: true, recipe: { ...RECIPE, title: "Recipe " + n } }),
  });
  try {
    await app.tab("Cook");
    const c = importCard(app.page);
    await c.locator("button[aria-label='From photos']").click();
    await c.locator("input[type=file]").setInputFiles([1, 2, 3].map((i) => ({ name: `p${i}.png`, mimeType: "image/png", buffer: PNG })));
    await app.page.waitForTimeout(600);
    assert.equal(await c.locator("img[alt^='Recipe picture']").count(), 3);
    await c.locator("button", { hasText: "A different recipe in each picture" }).click();
    await c.locator("button", { hasText: /^Import$/ }).click();
    await app.page.waitForTimeout(1200);
    assert.equal(app.calls.imp.length, 3);
    assert.ok(app.calls.imp.every((b) => b.images.length === 1 && b.images[0].type === "image/jpeg"));
    const t = await text(c);
    assert.match(t, /Recipe 1 of 2/);
    assert.match(t, /Picture 1 had no recipe in it/);
    await c.locator("button", { hasText: "Save to recipes" }).click();
    await app.page.waitForTimeout(800);
    assert.match(await text(c), /Here's how it came out.*Recipe 3/);
    await c.locator("button", { hasText: "Discard" }).click();
    await app.page.waitForTimeout(400);
    assert.equal(Object.keys(app.data("recipes")).filter((id) => id.startsWith("imp-")).length, 1);
  } finally { await app.close(); }
});

test("Skylight: syncs on open when stale, from the button, and after meal changes only", async () => {
  const data = household();
  data.settings.syncreport.ts = Date.now() - 2 * 3600e3; // last sync 2 hours ago
  const app = await startApp({ data, sky: { sync: { ok: true, planned: 1, moved: 0, updated: 0, removed: 0, events: 1, eventsMoved: 0, eventsRemoved: 0, listAdded: 2, report: [] } } });
  try {
    await app.page.waitForTimeout(3500);
    const syncs = () => app.calls.sky.filter((b) => b.action === "sync").length;
    assert.equal(syncs(), 1, "synced once on open");
    await app.page.locator("button", { hasText: /^Sync Skylight$/ }).click();
    await app.page.waitForTimeout(800);
    assert.equal(syncs(), 2);
    assert.match(await text(app.page.locator(".status", { hasText: "Skylight" })), /1 added, 2 grocery items updated, 1 make-ahead reminder updated/);
    await app.page.evaluate(() => window.dispatchEvent(new CustomEvent("fmdb:saved", { detail: { name: "shoplist" } })));
    await app.page.evaluate(() => { for (let i = 0; i < 3; i++) window.dispatchEvent(new CustomEvent("fmdb:saved", { detail: { name: "meals" } })); });
    await app.page.waitForTimeout(5000);
    assert.equal(syncs(), 3, "three meal saves become one sync; grocery saves don't sync meals");
    assert.deepEqual(app.errors, []);
  } finally { await app.close(); }
});

test("Skylight: a fresh sync report means no sync on open", async () => {
  const app = await startApp({ data: household() });
  try {
    await app.page.waitForTimeout(3500);
    assert.equal(app.calls.sky.filter((b) => b.action === "sync").length, 0);
  } finally { await app.close(); }
});

test("a week planned ahead shows its grocery list under Next week before it starts", async () => {
  const data = household();
  const later = "2099-01-01";
  data.meals = { ...data.meals, zz1: { date: later, day: "thu", kind: "dinner", status: "approved", title: "Future Soup", week: later, order: 999 } };
  data.shoplist = { ...(data.shoplist || {}), zzl: { name: "future beans", buy: "1 can (15 oz) future beans", need: "", covers: "Thu soup", section: "Pantry", kind: "recipe", order: 10, week: later, checked: false, have: false } };
  const app = await startApp({ data });
  try {
    await app.tab("Groceries");
    const body = async () => (await app.page.locator("body").innerText()).replace(/\s+/g, " ");
    assert.doesNotMatch(await body(), /future beans/);
    await app.page.locator("button", { hasText: /^Next week \(Jan 1 to Jan 1\)$/ }).click();
    await app.page.waitForTimeout(300);
    assert.match(await body(), /1 can \(15 oz\) future beans/);
    await app.page.locator("button", { hasText: /^This week$/ }).click();
    await app.page.waitForTimeout(300);
    assert.doesNotMatch(await body(), /future beans/);
    assert.deepEqual(app.errors, []);
  } finally { await app.close(); }
});

test("the finish screen can say No leftovers, remembers it, and can undo it", async () => {
  const data = household();
  const [rid, r] = Object.entries(data.recipes).find(([, x]) => (x.steps || []).length && x.date);
  r.pantryFor = r.date; // pantry already updated, so Done goes straight to the finish screen
  const app = await startApp({ data });
  try {
    await app.tab("Cook");
    await app.page.evaluate((id) => window.CookTab.open(id), rid);
    await app.page.waitForTimeout(300);
    await app.page.locator("button", { hasText: "Start cooking" }).click();
    for (let i = 0; i < 30; i++) {
      const done = app.page.locator("button", { hasText: /how did it go\?/ });
      if (await done.count()) { await done.click(); break; }
      await app.page.locator("button", { hasText: /^Next →$/ }).click();
    }
    await app.page.waitForTimeout(300);
    const body = async () => (await app.page.locator("body").innerText()).replace(/\s+/g, " ");
    assert.match(await body(), /Leftovers in the fridge/);
    await app.page.locator("button", { hasText: /^No leftovers$/ }).click();
    await app.page.waitForTimeout(600);
    assert.match(await body(), /No leftovers this time\. Nothing was added to the pantry\./);
    const saved = app.data("recipes")[rid];
    assert.ok(saved.leftNone, "remembered on the recipe");
    assert.equal(Object.values(app.data("pantry") || {}).filter((p) => /^Leftovers:/.test(p.name)).length, 0);
    await app.page.locator("button", { hasText: /^Undo$/ }).click();
    await app.page.waitForTimeout(600);
    assert.equal(app.data("recipes")[rid].leftNone, "");
    assert.match(await body(), /Leftovers in the fridge/);
    assert.deepEqual(app.errors, []);
  } finally { await app.close(); }
});

test("a 10-day plan's day strip covers every day and keeps today in it after tapping Today", async () => {
  const data = household();
  const iso = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
  const wk = iso(-1);
  data.meals = Object.fromEntries(Array.from({ length: 10 }, (_, i) => ["m" + i, { date: iso(i - 1), day: "", kind: "dinner", status: "approved", title: "Dinner " + i, week: wk, order: i }]));
  data.recipes = {};
  const app = await startApp({ data });
  try {
    await app.page.waitForTimeout(500);
    await app.page.locator("button", { hasText: /^Today$/ }).first().click();
    await app.page.waitForTimeout(800);
    const s = await app.page.locator(".dstrip").first().evaluate((e) => ({ n: e.children.length, on: !!e.querySelector("button.on"), first: e.children[0].getAttribute("aria-label") }));
    assert.equal(s.n, 10);
    assert.ok(s.on, "today is in the strip");
    assert.match(await app.page.locator("body").innerText(), /This week/);
    assert.deepEqual(app.errors, []);
  } finally { await app.close(); }
});
