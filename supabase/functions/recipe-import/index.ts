// Family Meals: import a recipe from a link (or pasted text) and rewrite it for this household.
//
// The app sends a recipe page URL, pictures of a recipe (screenshots of a post, a recipe card), or the recipe text. This function:
//   1. reads the page and pulls out the schema.org Recipe data most recipe sites embed for Google
//      (falls back to the page's plain text when a site has none),
//   2. reads the household's current rules (people.json, settings.json, equipment.json) from the private
//      data repo with the caller's own GitHub token,
//   3. asks Claude (Anthropic API) to rewrite it in the app's recipe format, adapted to the family,
//   4. returns the finished recipe. The app shows a preview and saves it only when someone taps Save.
//
// The Anthropic API key lives only in this function's secrets (ANTHROPIC_API_KEY), set by Jake in the
// Supabase dashboard. Callers prove who they are with the GitHub token the household app already holds:
// it must have push access to the private data repo, the same check as the skylight function.

const DATA_REPO = "Icekoph83/family-meals";
const ORIGINS = ["https://icekoph83.github.io", "http://localhost:8765", "http://127.0.0.1:8765"];
const MODEL = Deno.env.get("IMPORT_MODEL") || "claude-sonnet-5-5";
const MAX_SOURCE_CHARS = 40_000;
const MAX_IMAGES = 8;
const MAX_IMAGE_B64 = 3_000_000; // per photo, after the app shrinks it
const IMG_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
// Social sites (Instagram, Facebook, Threads) show posts only to signed-in people, but they hand the
// post's caption and cover picture to link-preview bots so shared links look right in chats.
const PREVIEW_UA = "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)";
const SOCIAL = /(^|\.)(instagram\.com|facebook\.com|fb\.watch|threads\.net|tiktok\.com|pinterest\.com|pin\.it)$/i;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

function cors(req: Request) {
  const o = req.headers.get("origin") || "";
  return {
    "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0],
    "Access-Control-Allow-Headers": "content-type, x-gh-token",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
function json(req: Request, status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json" } });
}

// ---- caller check (same as the skylight function) ------------------------------------------------------
const okTokens = new Map<string, number>();
async function sha(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function callerOk(t: string): Promise<boolean> {
  if (!t || t.length > 300) return false;
  const h = await sha(t);
  if ((okTokens.get(h) || 0) > Date.now()) return true;
  const r = await fetch(`https://api.github.com/repos/${DATA_REPO}`, {
    headers: { Authorization: `Bearer ${t}`, Accept: "application/vnd.github+json", "User-Agent": "family-meals-import" },
  });
  if (!r.ok) return false;
  const j = await r.json().catch(() => ({}));
  if (!(j?.permissions?.push)) return false;
  okTokens.set(h, Date.now() + 10 * 60_000);
  return true;
}
async function repoJson(t: string, path: string): Promise<any> {
  const r = await fetch(`https://api.github.com/repos/${DATA_REPO}/contents/${path}`, {
    headers: { Authorization: `Bearer ${t}`, Accept: "application/vnd.github.raw", "User-Agent": "family-meals-import" },
  });
  if (!r.ok) return null;
  return r.json().catch(() => null);
}

// ---- reading the recipe page ---------------------------------------------------------------------------
function safeUrl(u: string): URL | null {
  try {
    const x = new URL(u);
    if (!/^https?:$/.test(x.protocol)) return null;
    const h = x.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[)/.test(h)) return null;
    return x;
  } catch { return null; }
}
export function findRecipe(node: any): any {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) { for (const n of node) { const f = findRecipe(n); if (f) return f; } return null; }
  const t = node["@type"];
  if (t === "Recipe" || (Array.isArray(t) && t.includes("Recipe"))) return node;
  for (const k of ["@graph", "mainEntity", "itemListElement", "item"]) { const f = findRecipe(node[k]); if (f) return f; }
  return null;
}
export function meta(html: string, prop: string): string {
  const q = `(?:"([^"]*)"|'([^']*)')`;
  const a = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=${q}`, "i").exec(html)
    || new RegExp(`<meta[^>]+content=${q}[^>]*(?:property|name)=["']${prop}["']`, "i").exec(html);
  return decode(a?.[1] ?? a?.[2] ?? "");
}
function decode(s: string) {
  return s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
function b64(buf: ArrayBuffer) {
  const u = new Uint8Array(buf); let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}
async function fetchImage(src: string): Promise<{ type: string; data: string } | null> {
  const u = safeUrl(src); if (!u) return null;
  try {
    const r = await fetch(u, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15_000) });
    const t = (r.headers.get("content-type") || "").split(";")[0].trim();
    if (!r.ok || !IMG_TYPES.includes(t)) return null;
    const buf = await r.arrayBuffer();
    if (buf.byteLength > 2_200_000) return null;
    return { type: t, data: b64(buf) };
  } catch { return null; }
}
export function extract(html: string): { recipe: any; title: string; text: string } {
  let recipe: any = null;
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while (!recipe && (m = re.exec(html))) {
    try { recipe = findRecipe(JSON.parse(m[1].trim())); } catch { /* some sites ship broken JSON-LD */ }
  }
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || "").replace(/\s+/g, " ").trim();
  let text = "";
  if (!recipe) {
    text = html.replace(/<(script|style|noscript|svg|header|footer|nav)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<br\s*\/?>|<\/(p|li|h\d|div|tr)>/gi, "\n").replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&rsquo;/g, "'").replace(/&quot;|&ldquo;|&rdquo;/g, '"')
      .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim().slice(0, MAX_SOURCE_CHARS);
  }
  return { recipe, title, text };
}
function slim(r: any) {
  // keep what matters for cooking; drop reviews, images, nutrition blobs
  const keep = ["name", "description", "recipeYield", "prepTime", "cookTime", "totalTime", "recipeIngredient",
    "recipeInstructions", "recipeCuisine", "recipeCategory", "keywords", "author", "suitableForDiet"];
  const o: any = {};
  for (const k of keep) if (r[k] !== undefined) o[k] = r[k];
  if (o.author) o.author = [].concat(o.author).map((a: any) => a?.name || a).slice(0, 2);
  return JSON.stringify(o).slice(0, MAX_SOURCE_CHARS);
}

// ---- the household's rules ------------------------------------------------------------------------------
function householdText(people: any, settings: any, equipment: any): string {
  const lines: string[] = [];
  for (const p of Object.values<any>(people || {})) {
    const rules = (p.rules || []).map((r: any) => `${r.level}: ${r.text}${r.note ? ` (${r.note})` : ""}`).join("; ");
    lines.push(`- ${p.name} (${p.role}${p.spice ? `, spice: ${p.spice}` : ""}${p.likes ? `, likes ${p.likes}` : ""}): ${rules || "no restrictions"}`);
  }
  const notes = settings?.household?.notes || "";
  const have = Object.values<any>(equipment || {}).filter((e) => e.have === "yes").map((e) => e.name);
  const no = Object.values<any>(equipment || {}).filter((e) => e.have === "no").map((e) => e.name);
  return `People:\n${lines.join("\n")}\n\nHousehold notes: ${notes}\n\nKitchen equipment they have: ${have.join(", ")}.` +
    (no.length ? `\nThey do NOT have: ${no.join(", ")}.` : "");
}

const RULES = `You adapt recipes for one family's meal-planning app in Bowie, Maryland. Rewrite the source recipe in the app's format, keeping the dish recognizably the source's, and following these rules:
- Lenora is a toddler. Every recipe gets a "baby" line: what to set aside for her before salt, heat or sauce goes on, how to cut it (quarter grapes and grape tomatoes, smash beans and edamame, no whole nuts, no raw hard vegetables, small soft pieces), and no added salt. Use the strictest food-safety guidance for her portion.
- Respect every person's never/won't/avoid rules. If the source breaks one, change the recipe (swap the ingredient or method) and say what you changed in "changes". Shellfish is an allergy: never include it.
- Low sodium overall; prefer no-salt-added canned goods. Lean toward lower saturated fat (both adults watch cholesterol): don't add cream sauces; lean meats.
- Food safety: give internal temperatures as checks (poultry 165°F, ground meat 160°F, pork 145°F with rest, reheats 165°F). Separate boards for raw meat. Refrigerate leftovers within 2 hours.
- Appliances: Instant Pot Duo (liquid goes in first and the step's ingredient chips list it first; scrape after saute; thick things like crushed tomatoes layered on top without stirring; name the program: Pressure Cook High/Low, Rice for white rice, Saute, Slow Cook, etc.). Ninja Foodi Dual Heat air fry oven with probe (name the mode: Air Fry, Air Roast, Bake, Sear Crisp, Rapid Bake...). LG electric range with Conv. Bake / Conv. Roast (Auto Conversion is on, so give the normal temperature and just say Conv. Roast). GE over-the-range microwave (Power Level, Sensor Reheat, Defrost). Only use equipment they have.
- Quantities: keep the source's servings unless it's under 4; scale to about 4 (2 adults, a toddler, and leftovers for a lunch) when that's easy, and say so in "changes". Use US units. Write ingredient names plainly so a pantry match works ("black beans, no salt added, drained", not brand-first).
- Steps: short imperative titles, one action per step, a timer in seconds for anything timed, "uses" listing the ingredient ids used in that step, and a "check" for doneness or safety where it matters. Put chopping/measuring in "prep". Keep the step order the source tested.
- Cost: estimate the whole recipe at typical Maryland grocery prices (Harris Teeter) and write "~$14 ($3.50/serving)".
- Time: "Total N min · Prep N · Active N · Passive N", honest, including about 10 minutes of padding for prep where it fits.
- Never copy the source's wording; write the steps in your own words.
- Always answer by calling the save_recipe tool exactly once, with no other text.`;

const TOOL = {
  name: "save_recipe",
  description: "Return the adapted recipe in the app's format.",
  input_schema: {
    type: "object",
    required: ["title", "servings", "time", "cost", "intro", "baby", "ingredients", "steps", "equip", "flow", "safety", "leftovers", "veg", "changes"],
    properties: {
      title: { type: "string", description: "Descriptive title naming the main components" },
      servings: { type: "string" },
      time: { type: "string" },
      cost: { type: "string" },
      cuisine: { type: "string" },
      veg: { type: "boolean", description: "true if meatless (no meat, poultry or fish)" },
      intro: { type: "string", description: "1-2 sentences on what it is and why it works" },
      baby: { type: "string" },
      changes: { type: "array", items: { type: "string" }, description: "Each change from the source and why (family rule, safety, appliance, scaling). Empty if none." },
      equip: { type: "array", items: { type: "object", required: ["n", "use"], properties: { n: { type: "string" }, use: { type: "string" }, alt: { type: "string" } } } },
      flow: { type: "array", items: { type: "string" }, description: "4-6 one-line overview steps" },
      ingredients: { type: "array", items: { type: "object", required: ["id", "amt", "name"], properties: { id: { type: "string", description: "short unique id like 'chk' or 'tom'" }, amt: { type: "string" }, name: { type: "string" } } } },
      prep: { type: "array", items: { type: "object", required: ["title", "text"], properties: { title: { type: "string" }, text: { type: "string" }, uses: { type: "array", items: { type: "string" } }, timer: { type: "integer" } } } },
      steps: { type: "array", items: { type: "object", required: ["title", "text"], properties: { title: { type: "string" }, text: { type: "string" }, timer: { type: "integer" }, uses: { type: "array", items: { type: "string" } }, check: { type: "string" } } } },
      safety: { type: "array", items: { type: "string" } },
      leftovers: { type: "object", required: ["fridge", "freeze", "store", "reheat"], properties: { fridge: { type: "string" }, freeze: { type: "string" }, store: { type: "string" }, reheat: { type: "string" } } },
    },
  },
};

async function askClaude(key: string, household: string, source: string, sourceUrl: string, notes: string, images: { type: string; data: string }[] = []) {
  const pics = images.length ? `The recipe is in the ${images.length} attached picture${images.length > 1 ? "s" : ""} (screenshots or photos of a post, card or cookbook page, in order)${source ? ", with this text from the post" : ""}. Read every picture. If amounts are missing, give sensible ones and say so in "changes". If neither the pictures nor the text actually give the ingredients and the method (for example, only a photo of the finished dish), return title "NO_RECIPE" with empty ingredients and steps. Never invent a recipe from how a dish looks.\n\n` : "";
  const user = `Household:\n${household}\n\n${notes ? `Requests from the family for this recipe: ${notes}\n\n` : ""}${pics}Source recipe${sourceUrl ? ` (from ${sourceUrl})` : ""}:\n${source || "(see pictures)"}`;
  const content: any[] = images.map((im) => ({ type: "image", source: { type: "base64", media_type: im.type, data: im.data } }));
  content.push({ type: "text", text: user });
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL, max_tokens: 8000, system: RULES,
      tools: [TOOL], tool_choice: { type: "auto" }, // newer models don't accept a forced tool; RULES says to always call it
      messages: [{ role: "user", content }],
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error("claude"), { status: r.status, detail: j?.error?.message || "" });
  const use = (j.content || []).find((c: any) => c.type === "tool_use");
  if (!use) throw Object.assign(new Error("claude"), { status: 502, detail: "no recipe returned" });
  return { recipe: use.input, usage: j.usage };
}

// ---- handler ------------------------------------------------------------------------------------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
  if (req.method !== "POST") return json(req, 405, { error: "method" });
  const tok = (req.headers.get("x-gh-token") || "").trim();
  if (!(await callerOk(tok))) return json(req, 401, { error: "not_allowed" });
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return json(req, 503, { error: "not_configured" });
  let b: any = {};
  try { b = await req.json(); } catch { return json(req, 400, { error: "bad_json" }); }
  if (b.action === "status") return json(req, 200, { ok: true, configured: true, model: MODEL });

  const notes = String(b.notes || "").slice(0, 600);
  let source = "", sourceUrl = "", pageTitle = "", how = "text";
  let images: { type: string; data: string }[] = [];
  if (Array.isArray(b.images) && b.images.length) {
    if (b.images.length > MAX_IMAGES) return json(req, 400, { error: "too_many_photos" });
    for (const im of b.images) {
      const t = String(im?.type || ""), d = String(im?.data || "");
      if (!IMG_TYPES.includes(t) || !d || d.length > MAX_IMAGE_B64 || !/^[A-Za-z0-9+/=]+$/.test(d)) return json(req, 400, { error: "bad_photo" });
      images.push({ type: t, data: d });
    }
    source = String(b.text || "").slice(0, MAX_SOURCE_CHARS); how = "photos";
  } else if (b.url) {
    const u = safeUrl(String(b.url).trim());
    if (!u) return json(req, 400, { error: "bad_url" });
    sourceUrl = u.toString();
    const social = SOCIAL.test(u.hostname);
    let html = "";
    try {
      const pr = await fetch(u, { headers: { "User-Agent": social ? PREVIEW_UA : UA, Accept: "text/html,application/xhtml+xml", "Accept-Language": "en-US,en;q=0.9" }, redirect: "follow", signal: AbortSignal.timeout(20_000) });
      if (!pr.ok) return json(req, 422, { error: "page_blocked", status: pr.status });
      html = (await pr.text()).slice(0, 3_000_000);
    } catch { return json(req, 422, { error: "page_unreachable" }); }
    const x = extract(html);
    pageTitle = x.title;
    if (x.recipe) { source = slim(x.recipe); how = "recipe-data"; }
    else if (!social && x.text.length > 300) { source = x.text; how = "page-text"; }
    else {
      // A social post (or a page with no recipe text): use its caption and cover picture if it shares them.
      const cap = meta(html, "og:description") || meta(html, "description");
      const img = meta(html, "og:image");
      pageTitle = meta(html, "og:title") || pageTitle;
      const pic = img ? await fetchImage(img) : null;
      if (pic) images = [pic];
      if (cap.length > 40 || pic) { source = cap; how = "post-preview"; }
      else return json(req, 422, { error: social ? "social_post" : "no_recipe_found" });
    }
  } else if (b.text) {
    source = String(b.text).slice(0, MAX_SOURCE_CHARS);
    if (source.trim().length < 80) return json(req, 400, { error: "too_short" });
  } else return json(req, 400, { error: "nothing_to_import" });

  const [people, settings, equipment] = await Promise.all([
    repoJson(tok, "data/people.json"), repoJson(tok, "data/settings.json"), repoJson(tok, "data/equipment.json"),
  ]);
  try {
    const out = await askClaude(key, householdText(people, settings, equipment), source, sourceUrl, notes, images);
    const rec = out.recipe;
    if (rec.title === "NO_RECIPE" || !(rec.ingredients || []).length) {
      return json(req, 422, { error: how === "photos" ? "no_recipe_in_photos" : how === "post-preview" ? "social_post" : "no_recipe_found" });
    }
    if (sourceUrl) rec.source = `Adapted from ${pageTitle || new URL(sourceUrl).hostname} ${sourceUrl}`;
    rec.imported = { at: Date.now(), from: sourceUrl || (how === "photos" ? "photos" : "pasted text"), how, model: MODEL };
    return json(req, 200, { ok: true, recipe: rec, usage: out.usage });
  } catch (e: any) {
    const st = e?.status || 500, detail = String(e?.detail || "");
    console.error("claude call failed", st, detail);
    const error = st === 401 || st === 403 ? "bad_key" : /credit balance|billing/i.test(detail) ? "no_credit"
      : st === 429 || st === 529 ? "busy" : /model/i.test(detail) && st === 404 ? "bad_model" : "claude_failed";
    return json(req, error === "bad_key" || error === "no_credit" ? 503 : 502, { error, status: st, detail });
  }
});
