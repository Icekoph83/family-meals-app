// Made-up household data for browser tests, dated around the day the tests run.
// (The real household's data lives in a private repo and never goes in this public one.)
const pad = (n) => String(n).padStart(2, "0");
export const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const dayOffset = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return iso(d); };
const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const dayName = (s) => DAY[new Date(s + "T12:00:00").getDay()];
const satOf = (s) => { const d = new Date(s + "T12:00:00"); d.setDate(d.getDate() - ((d.getDay() + 1) % 7)); return iso(d); };

export function household() {
  const today = dayOffset(0), tomorrow = dayOffset(1), later = dayOffset(3);
  const meal = (id, date, title, extra = {}) => [id, { date, day: dayName(date), week: satOf(dayOffset(0)), kind: "dinner", order: 1, status: "approved", title, time: "30 min", cost: "about $10", note: "", ...extra }];
  const recipe = (id, date, title, ingredients, extra = {}) => [id, {
    date, day: dayName(date), order: 1, title, time: "Total 30 min · Prep 10 · Active 15 · Passive 5", servings: "4", cost: "~$10",
    ingredients: ingredients.map((name, i) => ({ id: "i" + i, amt: "1", name })),
    steps: [{ title: "Cook", text: "Cook everything.", uses: ["i0"] }, { title: "Serve", text: "Serve it." }],
    equip: [], flow: ["Cook", "Serve"], safety: [], leftovers: { fridge: "3 days", freeze: "", store: "", reheat: "" }, ...extra,
  }];
  return {
    meals: Object.fromEntries([
      meal("m1", today, "Bean Tacos", { skyId: "500", skyDate: today }),
      meal("m2", tomorrow, "Tomato Pasta", { ahead: "Thaw the sauce in the fridge." }),
      meal("m3", later, "Lentil Soup"),
    ]),
    recipes: Object.fromEntries([
      recipe("r1", today, "Bean Tacos", ["black beans, drained", "corn tortillas", "salsa"]),
      recipe("r2", tomorrow, "Tomato Pasta", ["penne pasta", "crushed tomatoes", "parmesan"]),
      recipe("r3", later, "Lentil Soup", ["red lentils", "carrots", "vegetable broth"]),
      recipe("r4", "", "Saved Chili", ["black beans", "crushed tomatoes", "onion"]),
    ]),
    pantry: {
      p1: { name: "Black beans", size: "15 oz can", qty: 2, state: "have", lots: [{ n: 2 }] },
      p2: { name: "Crushed tomatoes", size: "28 oz can", qty: 1, state: "have", lots: [{ n: 1 }] },
      p3: { name: "Onion", size: "", qty: 3, state: "have", lots: [{ n: 3 }] },
    },
    settings: { household: { notes: "" }, syncreport: { ts: Date.now(), items: [] } },
    shoplist: {},
    people: { a: { name: "Alex", role: "adult", rules: [] }, b: { name: "Sam", role: "adult", rules: [] } },
  };
}

export const RECIPE = {
  title: "Test Chili", servings: "4", time: "Total 40 min", cost: "~$12", intro: "A test.", baby: "Mash the beans.",
  changes: ["Used no-salt-added beans"], veg: true, equip: [], flow: ["a"], safety: [],
  ingredients: [{ id: "b", amt: "2 cans", name: "black beans" }], steps: [{ title: "Cook", text: "Cook it." }],
  leftovers: { fridge: "3 days", freeze: "3 months", store: "", reheat: "" },
};
