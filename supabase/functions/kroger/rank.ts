// Family Meals: re-rank Harris Teeter search results for a grocery line. Pure (no network); unit tested in
// tests/kroger-rank.test.mjs. Kroger's own order puts e.g. "baby spinach" baby-food pouches above bagged spinach,
// so: drop products from aisles the line isn't about (baby food, pet, health and beauty, household) unless the
// line asks for them, then prefer products whose name contains every word of the line, keeping Kroger's order
// as the tiebreak.

export type Product = { upc: string; name: string; brand?: string; size?: string; categories?: string[]; [k: string]: unknown };

const STOP = new Set(["and", "the", "with", "for", "fresh", "large", "small", "medium", "whole", "added", "salt", "low", "sodium", "lean", "each", "pack", "bag", "can", "cans", "jar", "box"]);
export function words(s: string): string[] {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\(.*?\)/g, " ")
    .split(/[^a-z]+/).filter((w) => w.length > 2 && !STOP.has(w))
    .map((w) => w.replace(/ies$/, "y").replace(/oes$/, "o").replace(/([^s])s$/, "$1"));
}

// Other names stores use. The search runs for both, and either name counts as a match.
const ALIASES: [RegExp, string][] = [
  [/\bscallions?\b/i, "green onions"], [/\bgreen onions?\b/i, "scallions"],
  [/\bchick ?peas?\b/i, "garbanzo beans"], [/\bgarbanzo beans?\b/i, "chickpeas"],
  [/\bcilantro\b/i, "fresh cilantro"], [/\bzucchini\b/i, "zucchini squash"],
  [/\bconfectioners'? sugar\b/i, "powdered sugar"], [/\bbell peppers?\b/i, "peppers"],
];
export function aliasTerm(term: string): string | null {
  for (const [re, other] of ALIASES) if (re.test(term)) return term.replace(re, other);
  return null;
}

// Fresh produce, herbs and fruit: for these, a product from the Produce section is the likely match.
const PRODUCE = new Set(words("onion scallion cilantro lime lemon avocado pepper cucumber spinach cabbage carrot garlic ginger tomato potato apple banana broccoli zucchini squash lettuce celery mushroom parsley basil mint dill thyme bell rosemary berry grape orange kale arugula jalapeno shallot leek radish beet pear peach plum mango pineapple melon herb romaine slaw coleslaw cauliflower asparagus eggplant corn"));
function isProduceLine(line: string) { const w = words(line).filter((x) => !["baby", "red", "green", "yellow", "english", "sweet", "bunch", "head", "shredded"].includes(x)); return w.length > 0 && w.every((x) => PRODUCE.has(x)); }

// Aisles a dinner ingredient almost never comes from, with the words that mean the line really does want them.
const OFF_AISLE: { cat: RegExp; name: RegExp; unless: RegExp }[] = [
  { cat: /\bbaby\b/i, name: /\b(baby food|stage [123]|puree|pouch|toddler|infant|gerber|happy baby|plum organics|beech-?nut|little spoon|once upon a farm|sprout organic)\b/i, unless: /\b(baby food|pouch|puree|toddler|infant|formula|teether|puffs)\b/i },
  { cat: /\bpet\b/i, name: /\b(dog|cat|puppy|kitten|pet)\b/i, unless: /\b(dog|cat|pet)\b/i },
  { cat: /\b(health|beauty|personal care|pharmacy)\b/i, name: /\b(supplement|vitamin|capsule|lotion|shampoo|soap|tablet)\b/i, unless: /\b(vitamin|supplement|soap|lotion)\b/i },
  { cat: /\b(household|cleaning|paper|laundry)\b/i, name: /\b(cleaner|detergent|wipes|scent|air freshener|candle)\b/i, unless: /\b(cleaner|detergent|wipes|paper|foil|wrap|bags?)\b/i },
];
export function offAisle(p: Product, line: string) {
  const cats = (p.categories || []).join(" "), name = `${p.name} ${p.brand || ""}`;
  return OFF_AISLE.some((o) => (o.cat.test(cats) || o.name.test(name)) && !o.unless.test(line));
}

// A different form of the food than the line asks for (bean soup for beans, spinach dip for spinach): kept, but lower.
const FORMS = /\b(soup|sauce|dip|chips?|crisps?|seasoning|mix|bars?|snacks?|juice|drink|smoothie|dressing|spread|flavou?red|flavou?r|puffs|crackers?|cookies?|candy|gummies|yogurt|ice cream|frozen meal|entree|kit|noodles?|ramen|cup|bowl|powder|dried|dehydrated)\b/gi;
export function formClash(p: Product, line: string) {
  const inLine = new Set((line.toLowerCase().match(FORMS) || []).map((x) => x.toLowerCase()));
  return (`${p.name}`.toLowerCase().match(FORMS) || []).some((f) => !inLine.has(f));
}

export function rank(line: string, products: Product[]): Product[] {
  const alt = aliasTerm(line);
  const wants = [words(line), ...(alt ? [words(alt)] : [])];
  const produce = isProduceLine(line);
  const scored = products.map((p, i) => {
    const have = new Set(words(`${p.name} ${p.brand || ""}`));
    // Best of the line's own words and its other name's words.
    let hits = 0, all = false;
    for (const want of wants) { const h = want.filter((w) => have.has(w)).length; if (h > hits) hits = h; if (want.length > 0 && h === want.length) all = true; }
    const inProduce = produce && (p.categories || []).some((c) => /produce/i.test(c));
    return { p, i, off: offAisle(p, line), all: all || (inProduce && hits > 0), form: formClash(p, line) && !inProduce, produceMiss: produce && !inProduce, hits };
  });
  const ok = scored.filter((s) => !s.off);
  const pool = ok.length ? ok : scored; // never hide everything
  return pool.sort((a, b) => Number(b.all) - Number(a.all) || Number(a.form) - Number(b.form) || Number(a.produceMiss) - Number(b.produceMiss) || b.hits - a.hits || a.i - b.i).map((s) => s.p);
}
