// Family Meals: apply Claude's reading of a grocery receipt to the household's data (README "Receipts" steps 3-6).
// Pure: takes the current shoplist, pantry, recipes and the model's answer, checks every reference, and returns the
// changes to save. No network. Unit tested in tests/receipt-apply.test.mjs.
//
// Claude decides what each receipt line is and which list item it matches; this file enforces the bookkeeping:
// only this week's not-yet-bought items, counts and "short" computed from the list's own numbers, pantry lots added
// the same way the app's "Bought it" button does, and adapt notes only on real recipes, dated to that recipe.

export type Answer = {
  not_a_receipt?: boolean;
  unreadable?: string;                 // why the images/text couldn't be read (then nothing is changed)
  store?: string;
  matched?: { sid: string; got: number; price?: number | null; sub?: string }[];
  pantry?: { pantryId?: string | null; name: string; size?: string; loc?: string; n: number }[];
  adapts?: { recipeId: string; text: string }[];
  unmatched?: string[];
  result?: string;
};
export type Patch = Record<string, unknown>;
export type Changes = {
  shoplist: Record<string, Patch>;
  pantry: Record<string, Patch>;        // new items carry every field; existing ones only what changes
  recipes: Record<string, Patch>;
  status: "done" | "failed" | "ignored";
  result: string;
  skipped: string[];                    // references from the model that didn't check out
};

const clean = (s: unknown, n = 300) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
export function leadCount(buy: unknown) { const m = /^\s*(\d+)\s/.exec(String(buy || "")); return m ? +m[1] : 1; }
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function monD(iso: string) { const [, m, d] = iso.split("-").map(Number); return `${MON[m - 1]} ${d}`; }
const norm = (s: unknown) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
const LOCS = new Set(["Fridge", "Freezer", "Pantry", "Counter"]);

export function applyReceipt(
  a: Answer,
  data: { shoplist: Record<string, any>; pantry: Record<string, any>; recipes: Record<string, any> },
  opts: { week: string; today: string; newId: () => string },
): Changes {
  const out: Changes = { shoplist: {}, pantry: {}, recipes: {}, status: "done", result: "", skipped: [] };
  if (a.not_a_receipt) { out.status = "ignored"; out.result = clean(a.result || "Not a grocery receipt.", 400); return out; }
  if (a.unreadable) { out.status = "failed"; out.result = clean(`Couldn't read the receipt: ${a.unreadable}`, 400); return out; }

  // 1. List items: this week's, not already bought, never twice.
  const seen = new Set<string>();
  for (const m of a.matched || []) {
    const x = data.shoplist[m.sid];
    if (!x || x.week !== opts.week || x.bought || x.kind === "check" || seen.has(m.sid)) { out.skipped.push(`list item ${m.sid}`); continue; }
    seen.add(m.sid);
    const got = Math.max(0, Math.round(Number(m.got) || 0)), want = leadCount(x.buy);
    const p: Patch = { bought: opts.today, got, have: got > 0, short: got < want, priced: `${opts.today} receipt` };
    if (typeof m.price === "number" && isFinite(m.price) && m.price >= 0) p.est = Math.round(m.price * 100) / 100;
    if (m.sub) p.sub = clean(m.sub, 80);
    out.shoplist[m.sid] = p;
  }

  // 2. Pantry: add a lot to the named item (reviving a used one) or create one, like the app's "Bought it".
  const byName = new Map<string, string>();
  for (const [id, p] of Object.entries(data.pantry)) if (p && !byName.has(norm(p.name))) byName.set(norm(p.name), id);
  const note = `Bought ${monD(opts.today)}`;
  for (const it of a.pantry || []) {
    const n = Math.max(0, Math.round(Number(it.n) || 0)), name = clean(it.name, 80);
    if (!n || !name) continue;
    const id = (it.pantryId && data.pantry[it.pantryId]) ? it.pantryId : byName.get(norm(name));
    if (id && !data.pantry[id]) {
      // created earlier from this same receipt: just add the lot
      (out.pantry[id].lots as any[]).push({ n, exp: "" });
    } else if (id) {
      const cur = data.pantry[id], prior = out.pantry[id]?.lots as any[] | undefined;
      const base = prior || (cur.state === "used" ? [] : (cur.lots || []).filter((l: any) => l && l.n > 0));
      out.pantry[id] = { lots: [...base, { n, exp: "" }], state: "have", low: false, note };
    } else {
      const nid = opts.newId();
      const cap = name.charAt(0).toUpperCase() + name.slice(1);
      out.pantry[nid] = { name: cap, size: clean(it.size, 60), lots: [{ n, exp: "" }], loc: LOCS.has(String(it.loc)) ? it.loc : "Pantry", note, state: "have", restock: "" };
      byName.set(norm(name), nid);
    }
  }

  // 3. One-night notes on recipes that come up short or swapped.
  for (const ad of a.adapts || []) {
    const r = data.recipes[ad.recipeId];
    const text = clean(ad.text, 600);
    if (!r || !r.date || !text) { out.skipped.push(`recipe ${ad.recipeId}`); continue; }
    out.recipes[ad.recipeId] = { adapt: { date: r.date, text } };
  }

  const n = Object.keys(out.shoplist).length;
  let result = clean(a.result, 600) || `${n} matched.`;
  const um = (a.unmatched || []).map((u) => clean(u, 60)).filter(Boolean);
  if (um.length && !/not matched/i.test(result)) result += ` Not matched: ${um.slice(0, 12).join(", ")}.`;
  out.result = result.slice(0, 900);
  return out;
}

// Apply a set of patches to a collection object (null deletes a field). Returns true if anything changed.
export function applyPatches(o: Record<string, any>, patches: Record<string, Patch>, allowCreate = false) {
  let changed = false;
  for (const [id, p] of Object.entries(patches)) {
    if (!o[id]) { if (!allowCreate) continue; o[id] = {}; }
    for (const [k, v] of Object.entries(p)) {
      if (v === null) { if (k in o[id]) { delete o[id][k]; changed = true; } }
      else if (JSON.stringify(o[id][k]) !== JSON.stringify(v)) { o[id][k] = v; changed = true; }
    }
  }
  return changed;
}
