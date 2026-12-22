// Unit tests for core.js (dates, weeks and pantry matching). Run: npm test  (or: node --test tests/)
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const core = createRequire(import.meta.url)("../core.js");

// ---- dates -------------------------------------------------------------------------------------------
test("satOf files every day under the Saturday that starts its week", () => {
  assert.equal(core.satOf("2026-12-19"), "2026-12-19"); // Saturday itself
  assert.equal(core.satOf("2026-12-22"), "2026-12-19"); // Tuesday
  assert.equal(core.satOf("2026-12-25"), "2026-12-19"); // Friday
  assert.equal(core.satOf("2026-12-26"), "2026-12-26"); // next Saturday
  assert.equal(core.satOf("2027-01-01"), "2026-12-26"); // across the new year
  assert.equal(core.satOf(""), "");
});

test("addDays crosses months, years and DST changes", () => {
  assert.equal(core.addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(core.addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(core.addDays("2026-03-08", 1), "2026-03-09"); // US spring-forward day
  assert.equal(core.addDays("2026-11-01", 1), "2026-11-02"); // US fall-back day
});

// ---- weeks -------------------------------------------------------------------------------------------
const m = (id, date, week, extra = {}) => ({ id, date, week, ...extra });

test("a meal belongs to the week it was filed under when nothing overlaps", () => {
  const meals = [m("a", "2026-12-20", "2026-12-19"), m("b", "2026-12-23", "2026-12-19")];
  assert.equal(core.wkOf(meals[1], meals), "2026-12-19");
});

test("weeks never overlap: a later week starting early takes over from its first day", () => {
  // Last week's plan ran Thu-Mon; this week's plan starts Monday. Monday counts in the new week.
  const meals = [
    m("a", "2026-12-10", "2026-12-05"),
    m("b", "2026-12-14", "2026-12-05"), // Monday, filed in the old week
    m("c", "2026-12-14", "2026-12-12"), // Monday, first night of the new week
    m("d", "2026-12-16", "2026-12-12"),
  ];
  assert.equal(core.wkOf(meals[1], meals), "2026-12-12");
  assert.equal(core.wkOf(meals[0], meals), "2026-12-05");
  assert.deepEqual(core.weekKeys(meals), ["2026-12-05", "2026-12-12"]);
});

test("a meal with no week key is filed by its date", () => {
  const meals = [m("a", "2026-12-22")];
  assert.equal(core.wkOf(meals[0], meals), "2026-12-19");
});

test("curWk uses the week of today's meal, even when it ends on the next Saturday", () => {
  // A Sun-Sat plan filed under its first Saturday: on the last Saturday, keep showing that plan.
  const meals = [m("a", "2026-12-13", "2026-12-12"), m("b", "2026-12-19", "2026-12-12")];
  assert.equal(core.curWk(meals, "2026-12-19"), "2026-12-12");
});

test("curWk falls back to the latest week that has started, or the first week", () => {
  const meals = [m("a", "2026-12-06", "2026-12-05"), m("b", "2026-12-28", "2026-12-26")];
  assert.equal(core.curWk(meals, "2026-12-22"), "2026-12-05"); // nothing this week yet: last week
  assert.equal(core.curWk(meals, "2026-11-30"), "2026-12-05"); // before any plan: the first week
  assert.equal(core.curWk([], "2026-12-22"), "");
});

test("mealsIn sorts by date, then by order within a day", () => {
  const meals = [
    m("dinner", "2026-12-22", "2026-12-19", { order: 2 }),
    m("lunch", "2026-12-22", "2026-12-19", { order: 1 }),
    m("mon", "2026-12-21", "2026-12-19", { order: 1 }),
    m("other", "2026-12-28", "2026-12-26", { order: 1 }),
  ];
  assert.deepEqual(core.mealsIn(meals, "2026-12-19", "2026-12-22").map((x) => x.id), ["mon", "lunch", "dinner"]);
});

// ---- pantry matching ---------------------------------------------------------------------------------
const pantry = [
  { id: "beans", name: "Black beans", size: "15 oz can" },
  { id: "lent", name: "Red lentils", size: "1 lb bag" },
  { id: "tort", name: "Flour tortillas", size: "10 ct" },
  { id: "gg", name: "Ground ginger", size: "jar" },
  { id: "fg", name: "Fresh ginger", size: "" },
  { id: "base", name: "Chicken base", size: "8 oz jar" },
  { id: "grape", name: "Grape tomatoes", size: "10 oz" },
  { id: "rice", name: "90-second brown rice", size: "8.5 oz pouch" },
];
const best = (name, amt = "") => { const c = core.candList({ name, amt }, pantry)[0]; return c && c.cov >= 1 ? c.it.id : null; };

test("toks ignores prep words, salt claims and plurals", () => {
  assert.deepEqual(core.toks("Black beans, no salt added, drained"), ["black", "bean"]);
  assert.deepEqual(core.toks("2 large tomatoes (diced)"), ["tomato"]);
});

test("same ingredient in different words matches fully", () => {
  assert.equal(best("black beans, no salt added, drained"), "beans");
  assert.equal(best("grape tomatoes, halved"), "grape");
});

test("a different kind of the same thing never matches", () => {
  assert.equal(best("green lentils"), null);    // red lentils on hand
  assert.equal(best("corn tortillas"), null);   // flour tortillas on hand
  assert.equal(best("diced tomatoes", "1 can"), null); // fresh grape tomatoes aren't canned
});

test("fresh and ground spices stay apart", () => {
  assert.equal(best("fresh ginger, grated"), "fg");
  assert.equal(best("ground ginger"), "gg");
});

test("water is assumed, but 'water plus base' looks for the base, either kind", () => {
  assert.deepEqual(core.candList({ name: "water" }, pantry), []);
  assert.equal(best("water plus 1 tsp chicken base"), "base");
  assert.equal(best("vegetable or chicken base"), "base");
});

test("a near match is only partial (quick-cook rice for brown rice)", () => {
  const c = core.candList({ name: "brown rice" }, pantry)[0];
  assert.equal(c.it.id, "rice");
  assert.ok(c.cov < 1);
});

test("coverage skips salt, pepper and oil and lists what's missing", () => {
  const r = core.coverage({ ingredients: [{ name: "black beans" }, { name: "salt" }, { name: "olive oil" }, { name: "feta" }] }, pantry);
  assert.deepEqual(r, { have: ["black beans → Black beans"], miss: ["feta"] });
});

test("contCount counts containers, rounding up, and ignores plain amounts", () => {
  assert.equal(core.contCount("2 cans (15 oz each)"), 2);
  assert.equal(core.contCount("1 1/2 cans"), 2);
  assert.equal(core.contCount("about 2 to 3 jars"), 3);
  assert.equal(core.contCount("1 1/2 cups"), 0);
});
