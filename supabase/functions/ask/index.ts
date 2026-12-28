// Family Meals: Claude for the web app, on demand (the in-app "Ask Claude" and every other live Claude feature).
//
// The app's GitHub Pages version has no Claude of its own, so these features used to queue questions for the
// hourly cloud task. This function gives the app the same call it has when it runs as a Claude artifact:
// POST {input: "prompt" | [{role, content}], json?: bool, tier?: "quick"|"default", images?: [{media_type, data}]}
// -> {text, truncated} (or {json} when json is true).
// Callers prove who they are with the household's GitHub token (push access to the private data repo), like the
// other household functions. Spending guard: at most LIMITS.perDay calls a day across the household, plus
// 20 a minute per token; usage is counted in private.ask_usage. Key: ANTHROPIC_API_KEY (same secret as the others).

import postgres from "npm:postgres@3.4.5";
import { buildRequest, extractJson, claudeError, LIMITS, type AskBody } from "./lib.ts";

const DATA_REPO = "Icekoph83/family-meals";
const ORIGINS = ["https://icekoph83.github.io", "http://localhost:8765", "http://127.0.0.1:8765"];
const TZ = "America/New_York";
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 2, idle_timeout: 20 });

function cors(req: Request) {
  const o = req.headers.get("origin") || "";
  return { "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0], "Access-Control-Allow-Headers": "content-type, x-gh-token", "Access-Control-Allow-Methods": "POST, OPTIONS", "Vary": "Origin" };
}
function json(req: Request, status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json" } });
}

const okTokens = new Map<string, number>();
const recent = new Map<string, number[]>();
async function sha(s: string) { const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join(""); }
async function caller(t: string): Promise<string | null> {
  if (!t || t.length > 300) return null;
  const h = await sha(t);
  if ((okTokens.get(h) || 0) > Date.now()) return h;
  const r = await fetch(`https://api.github.com/repos/${DATA_REPO}`, { headers: { Authorization: `Bearer ${t}`, Accept: "application/vnd.github+json", "User-Agent": "family-meals-ask" } });
  if (!r.ok) return null;
  const j = await r.json().catch(() => ({}));
  if (!(j?.permissions?.push)) return null;
  okTokens.set(h, Date.now() + 10 * 60_000);
  return h;
}
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
  if (req.method !== "POST") return json(req, 405, { error: "method" });
  const who = await caller((req.headers.get("x-gh-token") || "").trim());
  if (!who) return json(req, 401, { error: "not_allowed" });
  const now = Date.now(), mine = (recent.get(who) || []).filter((x) => now - x < 60_000);
  if (mine.length >= 20) return json(req, 429, { error: "rate_limited" });
  mine.push(now); recent.set(who, mine);

  let b: AskBody;
  try { b = await req.json(); } catch { return json(req, 400, { error: "bad_json_body" }); }
  let body;
  try { body = buildRequest(b); } catch (e: any) { return json(req, 400, { error: e?.code || "bad_input" }); }

  const day = today();
  const [u] = await sql`insert into private.ask_usage (day, calls) values (${day}, 1)
    on conflict (day) do update set calls = private.ask_usage.calls + 1 returning calls`;
  if (u.calls > LIMITS.perDay) return json(req, 429, { error: "daily_limit" });

  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return json(req, 503, { error: "not_configured" });
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(120_000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const code = claudeError(r.status, j?.error?.message || "");
      console.error("ask: claude", r.status, String(j?.error?.message || "").slice(0, 200));
      return json(req, code === "no_credit" ? 503 : code === "busy" ? 429 : 502, { error: code });
    }
    const text = (j.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("").trim();
    await sql`update private.ask_usage set in_tokens = in_tokens + ${j.usage?.input_tokens || 0}, out_tokens = out_tokens + ${j.usage?.output_tokens || 0} where day = ${day}`.catch(() => {});
    const truncated = j.stop_reason === "max_tokens";
    if (b.json) {
      try { return json(req, 200, { json: extractJson(text), truncated }); }
      catch { return json(req, 502, { error: "bad_json", text: text.slice(0, 2000) }); }
    }
    return json(req, 200, { text, truncated });
  } catch (e) {
    console.error("ask:", String((e as Error)?.message || e).slice(0, 200));
    return json(req, 502, { error: "claude_failed" });
  }
});
