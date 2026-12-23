// Unit tests for receipt bookkeeping (supabase/functions/receipt/apply.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { applyReceipt, applyPatches, leadCount, monD } from "../supabase/functions/receipt/apply.ts";

const WEEK = "2026-12-19", TODAY = "2026-12-23";
let n = 0;
const opts = { week: WEEK, today: TODAY, newId: () => "new" + ++n };
const data = () => ({
  shoplist: {
    beans: { name: "black beans", buy: "3 cans (15 oz each) black beans", week: WEEK, kind: "recipe", checked: true },
    pork: { name: "pork tenderloin", buy: "1 pack (about 1 1/2 lb) pork tenderloin", week: WEEK, kind: "recipe", checked: true },
    old: { name: "rice", buy: "1 bag rice", week: "2026-12-12", kind: "recipe" },
    done: { name: "limes", buy: "4 limes", week: WEEK, bought: "2026-12-20", have: true },
    chk: { name: "basics", buy: "Check eggs", week: WEEK, kind: "check" },
  },
  pantry: {
    p1: { name: "Black beans", lots: [{ n: 1, exp: "" }, { n: 0, exp: "" }], state: "have" },
    p2: { name: "Feta", lots: [], state: "used" },
  },
  recipes: { r1: { date: "2026-12-26", title: "Enchilada bake" }, undated: { date: "", title: "Saved" } },
});

test("matched items: bought today, count, short against the list's own number, price, swap", () => {
  const c = applyReceipt({ matched: [{ sid: "beans", got: 2, price: 2.58 }, { sid: "pork", got: 1, price: 9.12, sub: "Smithfield instead of HT" }] }, data(), opts);
  assert.deepEqual(c.shoplist.beans, { bought: TODAY, got: 2, have: true, short: true, priced: `${TODAY} receipt`, est: 2.58 });
  assert.deepEqual(c.shoplist.pork, { bought: TODAY, got: 1, have: true, short: false, priced: `${TODAY} receipt`, est: 9.12, sub: "Smithfield instead of HT" });
  assert.equal(c.status, "done");
});

test("never touches another week, an already-bought item, a check line, or the same item twice", () => {
  const c = applyReceipt({ matched: [{ sid: "old", got: 1 }, { sid: "done", got: 4 }, { sid: "chk", got: 1 }, { sid: "beans", got: 3 }, { sid: "beans", got: 3 }, { sid: "nope", got: 1 }] }, data(), opts);
  assert.deepEqual(Object.keys(c.shoplist), ["beans"]);
  assert.equal(c.skipped.length, 5);
});

test("nothing delivered: got 0, not had, short", () => {
  const c = applyReceipt({ matched: [{ sid: "pork", got: 0 }] }, data(), opts);
  assert.equal(c.shoplist.pork.have, false);
  assert.equal(c.shoplist.pork.short, true);
});

test("pantry: adds a lot to the same-named item, revives a used one, creates new ones", () => {
  const c = applyReceipt({ pantry: [
    { name: "black beans", n: 2 },
    { pantryId: "p2", name: "Feta crumbles", n: 1 },
    { name: "paper towels?", n: 0 },
    { name: "green onions", size: "1 bunch", loc: "Fridge", n: 1 },
    { name: "Green Onions", n: 1 },
  ] }, data(), opts);
  assert.deepEqual(c.pantry.p1.lots, [{ n: 1, exp: "" }, { n: 2, exp: "" }], "keeps live lots, drops empty ones, adds the new one");
  assert.deepEqual(c.pantry.p2, { lots: [{ n: 1, exp: "" }], state: "have", low: false, note: "Bought Dec 23" });
  const created = Object.entries(c.pantry).filter(([id]) => id.startsWith("new"));
  assert.equal(created.length, 1, "a second line with the same name adds to the new item");
  assert.deepEqual(created[0][1], { name: "Green onions", size: "1 bunch", lots: [{ n: 1, exp: "" }, { n: 1, exp: "" }], loc: "Fridge", note: "Bought Dec 23", state: "have", restock: "" });
});

test("adapt notes only on dated recipes, dated to that recipe", () => {
  const c = applyReceipt({ adapts: [{ recipeId: "r1", text: "Use 2 cans of beans; add 1 cup corn." }, { recipeId: "undated", text: "x" }, { recipeId: "ghost", text: "x" }] }, data(), opts);
  assert.deepEqual(c.recipes, { r1: { adapt: { date: "2026-12-26", text: "Use 2 cans of beans; add 1 cup corn." } } });
});

test("not a receipt, or unreadable: nothing changes", () => {
  const a = applyReceipt({ not_a_receipt: true, matched: [{ sid: "beans", got: 3 }] }, data(), opts);
  assert.equal(a.status, "ignored"); assert.deepEqual(a.shoplist, {});
  const b = applyReceipt({ unreadable: "the photo is blurry", matched: [{ sid: "beans", got: 3 }] }, data(), opts);
  assert.equal(b.status, "failed"); assert.match(b.result, /blurry/); assert.deepEqual(b.shoplist, {});
});

test("result adds what wasn't matched", () => {
  const c = applyReceipt({ matched: [{ sid: "beans", got: 3 }], unmatched: ["paper towels", "gum"], result: "1 matched." }, data(), opts);
  assert.equal(c.result, "1 matched. Not matched: paper towels, gum.");
});

test("helpers", () => {
  assert.equal(leadCount("3 cans (15 oz each)"), 3);
  assert.equal(leadCount("about 2 lb"), 1);
  assert.equal(monD("2026-12-23"), "Dec 23");
  const o = { a: { x: 1 } };
  assert.equal(applyPatches(o, { a: { x: null, y: [1] }, b: { z: 1 } }, true), true);
  assert.deepEqual(o, { a: { y: [1] }, b: { z: 1 } });
});
