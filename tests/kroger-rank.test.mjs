// Unit tests for re-ranking Harris Teeter search results (supabase/functions/kroger/rank.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { rank, offAisle, words, aliasTerm } from "../supabase/functions/kroger/rank.ts";

const p = (upc, name, categories = [], brand = "") => ({ upc, name, categories, brand });
const order = (line, list) => rank(line, list).map((x) => x.upc);

test("baby spinach is spinach, not baby food", () => {
  const list = [
    p("1", "Gerber 2nd Foods Spinach Apple Baby Food Pouch", ["Baby"]),
    p("2", "Happy Baby Organics Spinach Mango & Pear", ["Baby"], "Happy Baby"),
    p("3", "Harris Teeter Fresh Foods Market Baby Spinach", ["Produce"]),
    p("4", "Organic Girl Baby Spinach", ["Produce", "Natural & Organic"]),
  ];
  assert.deepEqual(order("baby spinach", list), ["3", "4"]);
});

test("a line that asks for baby food still gets baby food", () => {
  const list = [p("1", "Gerber Spinach Baby Food Pouch", ["Baby"]), p("3", "Baby Spinach", ["Produce"])];
  assert.equal(order("spinach baby food pouches", list)[0], "1");
});

test("products with every word of the line come first; other forms (soup) after; Kroger's order breaks ties", () => {
  const list = [p("a", "Black Bean Soup"), p("b", "Bush's Black Beans"), p("c", "Kidney Beans"), p("d", "Goya Black Beans")];
  assert.deepEqual(order("black beans, no salt added", list), ["b", "d", "a", "c"]);
});

test("a line that names the form gets that form", () => {
  const list = [p("a", "Tomatoes"), p("b", "Tomato Sauce")];
  assert.equal(order("tomato sauce", list)[0], "b");
});

test("pet, household and health aisles are dropped for food lines", () => {
  assert.equal(offAisle(p("x", "Purina Beef Dog Food", ["Pet Care"]), "lean ground beef"), true);
  assert.equal(offAisle(p("y", "Lemon Scent Dish Soap", ["Household"]), "lemons"), true);
  assert.equal(offAisle(p("z", "Lemons", ["Produce"]), "lemons"), false);
});

test("if everything is off-aisle, nothing is hidden", () => {
  assert.deepEqual(order("dragon fruit", [p("1", "Dragon Fruit Baby Puffs", ["Baby"])]), ["1"]);
});

test("words ignores sizes, plurals and filler", () => {
  assert.deepEqual(words("2 cans (15 oz each) black beans, no salt added"), ["black", "bean"]);
});

test("scallions are green onions, not green-onion ramen", () => {
  const list = [
    p("r1", "Maruchan Ramen Noodle Soup Green Onion Flavor", ["Pasta, Sauces, Grain"]),
    p("r2", "Nissin Cup Noodles Green Onion", ["Pasta, Sauces, Grain"]),
    p("g", "Green Onions", ["Produce"]),
    p("d", "Litehouse Freeze Dried Green Onions", ["Produce", "Spices"]),
  ];
  assert.deepEqual(order("scallions", list).slice(0, 1), ["g"]);
  assert.equal(aliasTerm("scallions"), "green onions");
});

test("fresh produce lines prefer the Produce section", () => {
  const list = [p("j", "Mrs. Renfro's Lime Salsa", ["Condiments"]), p("l", "Limes", ["Produce"])];
  assert.deepEqual(order("limes", list), ["l", "j"]);
});

test("chickpeas match garbanzo beans", () => {
  const list = [p("h", "Hummus Original"), p("g", "Goya Garbanzo Beans")];
  assert.equal(order("chickpeas, no salt added", list)[0], "g");
});
