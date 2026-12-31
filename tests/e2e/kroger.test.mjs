// Browser test: the Harris Teeter cart card (Groceries tab) against a fake Kroger function.
import test from "node:test";
import assert from "node:assert/strict";
import { startApp } from "./harness.mjs";
import { household } from "./fixtures.mjs";

const text = async (loc) => (await loc.innerText()).replace(/\s+/g, " ");
const P = (upc, name, size, price) => ({ upc, name, brand: "HT", size, price, promo: null, stock: null, image: null });

function withList() {
  const d = household(), week = Object.values(d.meals)[0].week;
  const line = (id, name, buy, order) => [id, { name, buy, week, kind: "recipe", order, section: "Pantry", have: false, checked: true }];
  d.shoplist = Object.fromEntries([
    line("s1", "black beans", "2 cans (15 oz each) black beans, no salt added", 1),
    line("s2", "pork tenderloin", "1 1/2 lb pork tenderloin", 2),
    line("s3", "dragon fruit", "1 dragon fruit", 3),
    ["s4", { name: "basics", buy: "Check eggs", week, kind: "check", have: true }], // pantry check done
  ]);
  d.settings = { ...(d.settings || {}), shopping: { mode: "harristeeter" } };
  return d;
}

function fakeKroger(state) {
  return (b, base) => {
    if (b.action === "status") return { ok: true, connected: state.connected, store: state.store };
    if (b.action === "connect") return { ok: true, url: base + "?kroger=connected" };
    if (b.action === "stores") return { ok: true, stores: [{ id: "09700123", name: "Harris Teeter Bowie", address: "Bowie, MD" }] };
    if (b.action === "setStore") { state.store = { id: b.id, name: b.name }; return { ok: true }; }
    if (b.action === "search") return { ok: true, results: Object.fromEntries(b.terms.map((t) => [t,
      t === "black beans" ? [P("0001", "HT Black Beans", "15.5 oz", 1.29), P("0002", "Bush's Black Beans", "15 oz", 1.79)]
      : t === "pork tenderloin" ? [P("0003", "Pork Tenderloin", "1.5 lb", 8.99)] : []])) };
    if (b.action === "add") return { ok: true, added: b.items.length };
    return { status: 400, body: { error: "action" } };
  };
}

test("Harris Teeter: connect, pick a store, review matches, add to cart, then reuse saved matches", async () => {
  const state = { connected: false, store: null };
  let app = await startApp({ data: withList(), kr: fakeKroger(state) });
  try {
    await app.tab("Groceries");
    const card = () => app.page.locator("#htcard");
    assert.match(await text(card()), /Connect Harris Teeter/);
    // Connecting leaves for Harris Teeter's sign-in; the fake sends straight back with ?kroger=connected.
    state.connected = true;
    await card().locator("button", { hasText: "Connect Harris Teeter" }).click();
    await app.page.waitForURL(/\?kroger=connected|\/$/);
    await app.page.waitForTimeout(1500);
    assert.match(await text(card()), /Harris Teeter is connected/);
    assert.doesNotMatch(app.page.url(), /kroger=/, "the address is cleaned up after the return");

    await card().locator("input").fill("20715");
    await card().locator("button", { hasText: "Find stores" }).click();
    await card().locator("button", { hasText: "Harris Teeter Bowie" }).click();
    await app.page.waitForTimeout(300);
    assert.match(await text(card()), /Shopping at Harris Teeter Bowie/);

    await card().locator("button", { hasText: /Fill my Harris Teeter cart \(3 items\)/ }).click();
    await app.page.waitForTimeout(500);
    assert.deepEqual(app.calls.kr.find((b) => b.action === "search").terms, ["black beans", "pork tenderloin", "dragon fruit"]);
    const t = await text(card());
    assert.match(t, /HT Black Beans 15.5 oz · \$1.29/);
    assert.match(t, /No match at Harris Teeter/);
    assert.match(t, /2 items · about \$11.57/); // 2 × 1.29 + 8.99
    // Pick the other bean brand, then add.
    assert.equal(await card().locator(".krpick").count(), 3, "one card per choice");
    await card().locator(".krpick", { hasText: "Bush's Black Beans" }).click();
    assert.equal(await card().locator(".krpick.on", { hasText: "Bush's Black Beans" }).getAttribute("aria-pressed"), "true");
    await card().locator("button", { hasText: "Delivery" }).click();
    await card().locator("button", { hasText: /Add 2 items to my Harris Teeter cart/ }).click();
    await app.page.waitForTimeout(600);
    const add = app.calls.kr.find((b) => b.action === "add");
    assert.deepEqual(add, { action: "add", modality: "DELIVERY", items: [{ upc: "0002", quantity: 2 }, { upc: "0003", quantity: 1 }] });
    assert.match(await text(card()), /Added 2 items to your Harris Teeter cart/);
    assert.equal(app.data("settings").kroger.map["black beans"].upc, "0002");
    assert.deepEqual(app.errors, []);
  } finally { await app.close(); }

  // Next time: saved matches are used without searching again; only the unmatched line is searched.
  const d = withList(); d.settings.kroger = { map: { "black beans": { upc: "0002", name: "Bush's Black Beans", size: "15 oz", price: 1.79 }, "pork tenderloin": { upc: "0003", name: "Pork Tenderloin", size: "1.5 lb", price: 8.99 } } };
  app = await startApp({ data: d, kr: fakeKroger({ connected: true, store: { id: "09700123", name: "Harris Teeter Bowie" } }) });
  try {
    await app.tab("Groceries");
    await app.page.locator("#htcard button", { hasText: /Fill my Harris Teeter cart/ }).click();
    await app.page.waitForTimeout(500);
    assert.deepEqual(app.calls.kr.find((b) => b.action === "search").terms, ["dragon fruit"]);
    assert.match(await text(app.page.locator("#htcard")), /Bush's Black Beans/);
  } finally { await app.close(); }
});

test("Harris Teeter: Fill waits for the pantry check, like the other order buttons", async () => {
  const d = withList(); d.shoplist.s3.checked = false;
  const app = await startApp({ data: d, kr: fakeKroger({ connected: true, store: { id: "1", name: "Harris Teeter Bowie" } }) });
  try {
    await app.tab("Groceries");
    const b = app.page.locator("#htcard button", { hasText: /Fill my Harris Teeter cart/ });
    assert.match(await b.innerText(), /finish the pantry check: 1 left/);
    assert.equal(await b.isDisabled(), true);
  } finally { await app.close(); }
});

test("Harris Teeter: a line with two sizes becomes two rows, each pre-picking its size", async () => {
  const d = withList(), week = Object.values(d.meals)[0].week;
  d.shoplist = { e: { name: "green chile enchilada sauce", buy: "1 can (28 oz) + 1 can (10 oz) green chile enchilada sauce", week, kind: "recipe", order: 1, have: false, checked: true } };
  const app = await startApp({ data: d, kr: (b) => b.action === "status" ? { ok: true, connected: true, store: { id: "1", name: "Harris Teeter Bowie" } }
    : b.action === "search" ? { ok: true, results: { "green chile enchilada sauce": [P("10", "Old El Paso Green Chile Enchilada Sauce", "10 oz", 1.99), P("19", "Old El Paso Green Chile Enchilada Sauce", "19 oz", 2.99), P("28", "Las Palmas Green Chile Enchilada Sauce", "28 oz", 3.49)] } }
    : b.action === "add" ? { ok: true, added: b.items.length } : {} });
  try {
    await app.tab("Groceries");
    await app.page.locator("#htcard button", { hasText: /Fill my Harris Teeter cart \(1 item\)/ }).click();
    await app.page.waitForTimeout(500);
    const t = await text(app.page.locator("#htcard"));
    assert.match(t, /1 can \(28 oz\) green chile enchilada sauce/);
    assert.match(t, /1 can \(10 oz\) green chile enchilada sauce/);
    assert.equal(app.calls.kr.filter((b) => b.action === "search").length, 1, "searched once for both sizes");
    await app.page.locator("#htcard button", { hasText: /Add 2 items/ }).click();
    await app.page.waitForTimeout(500);
    assert.deepEqual(app.calls.kr.find((b) => b.action === "add").items, [{ upc: "28", quantity: 1 }, { upc: "10", quantity: 1 }]);
    const map = app.data("settings").kroger.map;
    assert.equal(map["green chile enchilada sauce|28oz"].upc, "28");
    assert.equal(map["green chile enchilada sauce|10oz"].upc, "10");
  } finally { await app.close(); }
});

test("Harris Teeter card stays hidden until the Kroger keys are set", async () => {
  const app = await startApp({ data: withList() });
  try {
    await app.tab("Groceries");
    await app.page.waitForTimeout(500);
    assert.equal(await app.page.locator("#htcard").count(), 0);
  } finally { await app.close(); }
});

test("Harris Teeter is one of the three ways to shop, inside the same card", async () => {
  const d = withList(); d.settings.shopping = { mode: "store" };
  const app = await startApp({ data: d, kr: fakeKroger({ connected: true }) });
  try {
    await app.tab("Groceries");
    const body = async () => (await app.page.locator("body").innerText()).replace(/\s+/g, " ");
    assert.equal(await app.page.locator("#htcard").count(), 0, "no Harris Teeter controls while shopping in store");
    await app.page.locator("button", { hasText: /^Harris Teeter cart$/ }).click();
    await app.page.waitForTimeout(500);
    assert.equal(app.data("settings").shopping.mode, "harristeeter");
    const card = app.page.locator(".card", { has: app.page.locator("text=How are we shopping this week?") });
    assert.equal(await card.locator("#htcard").count(), 1, "the cart controls are inside the shopping card");
    assert.match(await body(), /Which Harris Teeter\?/);
    assert.doesNotMatch(await body(), /Build Instacart cart/);
    await app.page.locator("button", { hasText: /^Instacart order$/ }).click();
    await app.page.waitForTimeout(500);
    assert.equal(await app.page.locator("#htcard").count(), 0);
    assert.match(await body(), /Build Instacart cart/);
    assert.deepEqual(app.errors, []);
  } finally { await app.close(); }
});
