// Unit tests for the Skylight sync rules (supabase/functions/skylight/plan.ts). No Skylight or GitHub calls.
// Run: npm test   (needs Node 22.6+ for --experimental-strip-types, which loads the .ts file directly)
import test from "node:test";
import assert from "node:assert/strict";
import * as P from "../supabase/functions/skylight/plan.ts";

const TODAY = "2026-12-22";
const NOON = Date.parse("2026-12-22T12:00:00-05:00");
const sittings = (...list) => new Map(list.map(([id, date, title = ""]) => [id, { id, dates: [date], title }]));
const meal = (date, extra = {}) => ({ date, title: "Dish", status: "approved", kind: "dinner", ...extra });
const types = (steps) => steps.map((s) => s.type);

test("a new approved dinner is planned in the Dinner slot; a lunch in the Lunch slot", () => {
  const { steps } = P.planMeals({ d: meal("2026-12-23", { note: "n" }), l: meal("2026-12-23", { kind: "lunch" }) }, sittings(), TODAY, NOON);
  const [a, b] = steps.filter((s) => s.type === "sittingCreate").sort((x, y) => x.id.localeCompare(y.id));
  assert.deepEqual(a.body, { meal_category_id: P.DINNER, date: "2026-12-23", summary: "Dish", note: "n" });
  assert.equal(b.body.meal_category_id, P.LUNCH);
  assert.equal(a.idField, "skyId");
});

test("takeout nights are sent; away nights and unapproved meals are not", () => {
  const meals = { t: meal("2026-12-27", { kind: "takeout" }), a: meal("2026-12-25", { kind: "away" }), p: meal("2026-12-26", { status: "proposed" }) };
  const { steps } = P.planMeals(meals, sittings(), TODAY, NOON);
  assert.deepEqual(steps.map((s) => s.id), ["t"]);
});

test("past days are never back-filled", () => {
  const { steps } = P.planMeals({ old: meal("2026-12-20") }, sittings(), TODAY, NOON);
  assert.deepEqual(steps, []);
});

test("plan moved on purpose (sitting still on skyDate): move the sitting", () => {
  const meals = { m: meal("2026-12-27", { skyId: "9", skyDate: "2026-12-26" }) };
  const { steps, report } = P.planMeals(meals, sittings(["9", "2026-12-26"]), TODAY, NOON);
  assert.deepEqual(steps, [{ type: "sittingPatch", id: "m", sid: "9", date: "2026-12-26", body: { date: "2026-12-27" }, patch: { skyDate: "2026-12-27" }, count: "moved" }]);
  assert.deepEqual(report, []);
});

test("someone moved it on the frame: report it, change nothing", () => {
  const meals = { m: meal("2026-12-28", { title: "Bake", skyId: "9", skyDate: "2026-12-28" }) };
  const { steps, report } = P.planMeals(meals, sittings(["9", "2026-12-29"]), TODAY, NOON);
  assert.deepEqual(steps, []);
  assert.deepEqual(report, ["Skylight has Bake on 2026-12-29, the plan has it on 2026-12-28."]);
});

test("deleted on the frame: report it, don't re-add it", () => {
  const { steps, report } = P.planMeals({ m: meal("2026-12-23", { title: "Tacos", skyId: "9", skyDate: "2026-12-23" }) }, sittings(), TODAY, NOON);
  assert.deepEqual(steps, []);
  assert.deepEqual(report, ["Tacos (2026-12-23) is no longer on Skylight."]);
});

test("added by hand on the frame: report future ones only", () => {
  const { report } = P.planMeals({}, sittings(["1", "2026-12-30", "Pizza"], ["2", "2026-12-18", "Old"]), TODAY, NOON);
  assert.deepEqual(report, ["Skylight has Pizza on 2026-12-30, which isn't in the plan."]);
});

test("dish changed (skylightStale): rename in place, and move along with it", () => {
  const meals = { m: meal("2026-12-25", { title: "New dish", note: "x", skyId: "9", skyDate: "2026-12-24", skylightStale: true }) };
  const { steps } = P.planMeals(meals, sittings(["9", "2026-12-24"]), TODAY, NOON);
  assert.deepEqual(steps[0], { type: "sittingPatch", id: "m", sid: "9", date: "2026-12-24", body: { summary: "New dish", note: "x", date: "2026-12-25" }, patch: { skyDate: "2026-12-25", skylightStale: false }, count: "updated" });
});

test("a night changed to away: the future sitting is removed and the ids cleared", () => {
  const { steps } = P.planMeals({ m: meal("2026-12-25", { kind: "away", skyId: "9" }) }, sittings(["9", "2026-12-25"]), TODAY, NOON);
  assert.deepEqual(steps, [{ type: "sittingDelete", id: "m", sid: "9", date: "2026-12-25", patch: { skyId: null, skyDate: null } }]);
});

test("make-ahead reminder: 8 PM the evening before, in Eastern time", () => {
  const { steps } = P.planMeals({ m: meal("2026-12-24", { title: "Pork", ahead: "Thaw it", skyId: "9", skyDate: "2026-12-24" }) }, sittings(["9", "2026-12-24"]), TODAY, NOON);
  const ev = steps.find((s) => s.type === "eventCreate");
  assert.equal(ev.body.summary, "Make ahead: Pork");
  assert.equal(ev.body.starts_at, "2026-12-23T20:00:00-05:00");
  assert.equal(ev.body.ends_at, "2026-12-23T20:30:00-05:00");
  assert.deepEqual(ev.patch, { aheadEventDate: "2026-12-24" });
});

test("make-ahead reminder uses daylight time in summer", () => {
  const { steps } = P.planMeals({ m: meal("2026-07-10", { ahead: "x" }) }, sittings(), "2026-07-08", Date.parse("2026-07-08T12:00:00-04:00"));
  assert.equal(steps.find((s) => s.type === "eventCreate").body.starts_at, "2026-07-09T20:00:00-04:00");
});

test("no reminder once that evening has passed, or when the prep is already done", () => {
  const late = Date.parse("2026-12-22T21:00:00-05:00");
  assert.deepEqual(types(P.planMeals({ m: meal("2026-12-23", { ahead: "x" }) }, sittings(), TODAY, late).steps), ["sittingCreate"]);
  assert.deepEqual(types(P.planMeals({ m: meal("2026-12-24", { ahead: "x", aheadDone: { how: "done" } }) }, sittings(), TODAY, NOON).steps), ["sittingCreate"]);
});

test("reminder follows the meal when it moves, and goes away when the prep note is cleared", () => {
  const moved = P.planMeals({ m: meal("2026-12-25", { ahead: "x", aheadEvent: "7", aheadEventDate: "2026-12-24", skyId: "9", skyDate: "2026-12-25" }) }, sittings(["9", "2026-12-25"]), TODAY, NOON).steps;
  assert.equal(moved[0].type, "eventPut");
  assert.equal(moved[0].body.starts_at, "2026-12-24T20:00:00-05:00");
  const cleared = P.planMeals({ m: meal("2026-12-25", { ahead: "", aheadEvent: "7", skyId: "9", skyDate: "2026-12-25" }) }, sittings(["9", "2026-12-25"]), TODAY, NOON).steps;
  assert.deepEqual(cleared, [{ type: "eventDelete", id: "m", ev: "7", patch: { aheadEvent: null, aheadEventDate: null } }]);
});

test("readSittings keeps dinner and lunch sittings inside the window", () => {
  const doc = { data: [
    { id: 1, attributes: { instances: ["2026-12-23"], summary: "A" }, relationships: { meal_category: { data: { id: P.DINNER } } } },
    { id: 2, attributes: { instances: ["2026-12-23"] }, relationships: { meal_category: { data: { id: "breakfast" } } } },
    { id: 3, attributes: { instances: ["2026-10-01"] }, relationships: { meal_category: { data: { id: P.LUNCH } } } },
  ] };
  const s = P.readSittings(doc, "2026-12-15", "2027-01-05");
  assert.deepEqual([...s.keys()], ["1"]);
});

test("grocery follow-ups: extras, queued and re-sized lines, removals", () => {
  const shop = {
    ex: { kind: "extra", week: "2026-12-19", buy: "1 pack paper towels" },
    oldEx: { kind: "extra", week: "2026-12-12", buy: "last week's extra" },
    q: { buy: "1 can beans", skyQueue: true },
    qSent: { buy: "x", skyQueue: true, skySent: true, skyItem: "5" },
    rl: { buy: "3 cans beans", skyItem: "6", skySent: true, skyRelabel: true },
    have: { kind: "extra", week: "2026-12-19", buy: "y", have: true },
    chk: { kind: "check", week: "2026-12-19", buy: "Check eggs" },
  };
  const { steps, removed } = P.planList(shop, { skyRemove: ["11", "bad id", 12] }, P.satKey(TODAY));
  assert.deepEqual(steps, [
    { type: "itemAdd", id: "ex", label: "1 pack paper towels", patch: { skySent: true, skyQueue: null } },
    { type: "itemAdd", id: "q", label: "1 can beans", patch: { skySent: true, skyQueue: null } },
    { type: "save", id: "qSent", patch: { skyQueue: null } },
    { type: "itemRename", id: "rl", item: "6", label: "3 cans beans", patch: { skyRelabel: null } },
    { type: "itemDelete", item: "11" },
    { type: "itemDelete", item: "12" },
  ]);
  assert.deepEqual(removed, ["11", "12"]);
});

test("applyPatches sets and deletes fields, skips missing records, and reports changes", () => {
  const o = { a: { x: 1, y: 2 } };
  assert.equal(P.applyPatches(o, { a: { x: 1, y: null, z: 3 }, gone: { x: 1 } }), true);
  assert.deepEqual(o, { a: { x: 1, z: 3 } });
  assert.equal(P.applyPatches(o, { a: { x: 1 } }), false);
});

test("satKey and the sync window", () => {
  assert.equal(P.satKey("2026-12-22"), "2026-12-19");
  assert.equal(P.satKey("2026-12-26"), "2026-12-26");
  assert.deepEqual(P.syncWindow(TODAY), { lo: "2026-12-15", hi: "2027-01-05" });
});

test("a dinner already on Skylight (same day, same name, id never saved) is linked, not added again", () => {
  const { steps, report } = P.planMeals({ a: meal("2026-12-23", { title: "Dan Dan Noodles" }) },
    sittings(["s1", "2026-12-23", "dan dan  noodles"], ["s2", "2026-12-23", "Dan Dan Noodles"]), TODAY, NOON);
  assert.deepEqual(types(steps).filter((t) => t.startsWith("sitting") || t === "save"), ["save"]);
  assert.deepEqual(steps[0].patch, { skyId: "s1", skyDate: "2026-12-23", skylightStale: false });
  assert.equal(report.length, 1, "the leftover duplicate is still reported");
});

test("a sitting another meal points to is never adopted, and a different name isn't either", () => {
  const { steps } = P.planMeals({
    a: meal("2026-12-23", { title: "Tacos", skyId: "s1", skyDate: "2026-12-23" }),
    b: meal("2026-12-23", { title: "Tacos" }),
    c: meal("2026-12-24", { title: "Chili" }),
  }, sittings(["s1", "2026-12-23", "Tacos"], ["s3", "2026-12-24", "Soup"]), TODAY, NOON);
  const b = steps.find((s) => s.id === "b"), c = steps.find((s) => s.id === "c");
  assert.equal(b.type, "sittingCreate");
  assert.equal(c.type, "sittingCreate");
});

test("newId reads the id from every reply shape Skylight might send", () => {
  assert.equal(P.newId({ data: { id: 5, type: "meal_sitting" } }), "5");
  assert.equal(P.newId({ data: [{ id: "77" }] }), "77");
  assert.equal(P.newId({ id: "9" }), "9");
  assert.equal(P.newId({ meal_sitting: { id: 12 } }), "12");
  assert.equal(P.newId({ data: null }), "");
  assert.equal(P.newId(undefined), "");
});
