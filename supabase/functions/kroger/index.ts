// Family Meals: Harris Teeter cart through the official Kroger public API (Products, Locations, Cart).
//
// - The household signs in to Harris Teeter once ("connect"): Kroger's sign-in page sends them back to this
//   function's address with a one-time code, which is traded for a refresh token kept in private.kroger_auth
//   (owner-only). The app never sees Kroger tokens.
// - "stores" finds Harris Teeter stores near a ZIP; "setStore" remembers the household's store.
// - "search" looks up products and prices at that store (app-level token, no sign-in needed).
// - "add" puts items into the household's own Harris Teeter cart. The API stops there: there is no
//   checkout, payment or order call. The household reviews the cart and checks out on harristeeter.com.
//
// Keys: KROGER_CLIENT_ID / KROGER_CLIENT_SECRET in this function's secrets, set by Jake in Supabase.
// Callers (except Kroger's redirect back) prove who they are with the household GitHub token, like the
// skylight and recipe-import functions.

import postgres from "npm:postgres@3.4.5";
import { rank, aliasTerm } from "./rank.ts";

const API = "https://api.kroger.com/v1";
const SELF = "https://llxfgkxooclkqaazjqbg.supabase.co/functions/v1/kroger";
const APP = "https://icekoph83.github.io/family-meals-app/";
const HOUSE = "jake";
const DATA_REPO = "Icekoph83/family-meals";
const ORIGINS = ["https://icekoph83.github.io", "http://localhost:8765", "http://127.0.0.1:8765"];
const SCOPES = "cart.basic:write product.compact";
const STATE_MS = 15 * 60_000;

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 2, idle_timeout: 20 });
const ID = () => Deno.env.get("KROGER_CLIENT_ID") || "", SECRET = () => Deno.env.get("KROGER_CLIENT_SECRET") || "";

function cors(req: Request) {
  const o = req.headers.get("origin") || "";
  return { "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0], "Access-Control-Allow-Headers": "content-type, x-gh-token", "Access-Control-Allow-Methods": "POST, OPTIONS", "Vary": "Origin" };
}
function json(req: Request, status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json" } });
}

// ---- caller check (same as the other household functions) ------------------------------------------
const okTokens = new Map<string, number>();
async function sha(s: string) { const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join(""); }
async function callerOk(req: Request): Promise<boolean> {
  const t = (req.headers.get("x-gh-token") || "").trim();
  if (!t || t.length > 300) return false;
  const h = await sha(t);
  if ((okTokens.get(h) || 0) > Date.now()) return true;
  const r = await fetch(`https://api.github.com/repos/${DATA_REPO}`, { headers: { Authorization: `Bearer ${t}`, Accept: "application/vnd.github+json", "User-Agent": "family-meals-kroger" } });
  if (!r.ok) return false;
  const j = await r.json().catch(() => ({}));
  if (!(j?.permissions?.push)) return false;
  okTokens.set(h, Date.now() + 10 * 60_000);
  return true;
}

// ---- Kroger tokens -----------------------------------------------------------------------------------
class KrogerError extends Error { status: number; detail: string; constructor(status: number, detail = "") { super(`kroger_${status}`); this.status = status; this.detail = detail; } }
async function tokenCall(form: Record<string, string>) {
  const r = await fetch(`${API}/connect/oauth2/token`, {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(`${ID()}:${SECRET()}`), "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(form).toString(),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new KrogerError(r.status, j?.error_description || j?.error || "");
  return j as { access_token: string; refresh_token?: string; expires_in?: number };
}
// App token for product and store lookups (no household sign-in needed), cached in memory.
let appTok = { t: "", exp: 0 };
async function appToken() {
  if (appTok.t && appTok.exp > Date.now() + 60_000) return appTok.t;
  const j = await tokenCall({ grant_type: "client_credentials", scope: "product.compact" });
  appTok = { t: j.access_token, exp: Date.now() + (j.expires_in || 1800) * 1000 };
  return appTok.t;
}
class NotConnected extends Error {}
// The household's token for the cart, refreshed under a lock so two calls never spend one refresh token.
async function userToken(force = false): Promise<string> {
  return await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(57693101)`;
    const [row] = await tx`select access_token, refresh_token, expires_at from private.kroger_auth where id = ${HOUSE}`;
    if (!row?.refresh_token) throw new NotConnected();
    if (!force && row.access_token && new Date(row.expires_at).getTime() > Date.now() + 60_000) return row.access_token as string;
    let j;
    try { j = await tokenCall({ grant_type: "refresh_token", refresh_token: row.refresh_token }); }
    catch (_) {
      await tx`update private.kroger_auth set access_token = null, refresh_token = null, updated_at = now() where id = ${HOUSE}`;
      throw new NotConnected();
    }
    await tx`update private.kroger_auth set access_token = ${j.access_token}, refresh_token = ${j.refresh_token || row.refresh_token},
               expires_at = ${new Date(Date.now() + (j.expires_in || 1800) * 1000)}, updated_at = now() where id = ${HOUSE}`;
    return j.access_token;
  }) as string;
}
async function kroger(method: string, path: string, tok: string, body?: unknown) {
  const r = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${tok}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new KrogerError(r.status, text.slice(0, 300));
  return text ? JSON.parse(text) : null;
}
const clean = (s: unknown, n = 120) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);

// ---- sign-in round trip ------------------------------------------------------------------------------
async function callback(url: URL): Promise<Response> {
  const back = (result: string) => new Response(null, { status: 302, headers: { Location: `${APP}?kroger=${result}#shop` } });
  const state = url.searchParams.get("state") || "", code = url.searchParams.get("code") || "";
  if (url.searchParams.get("error")) return back("declined");
  const [row] = await sql`select state, state_at from private.kroger_auth where id = ${HOUSE}`;
  if (!row?.state || !state || row.state !== state || Date.now() - new Date(row.state_at).getTime() > STATE_MS || !code) return back("expired");
  try {
    const j = await tokenCall({ grant_type: "authorization_code", code, redirect_uri: SELF });
    await sql`update private.kroger_auth set access_token = ${j.access_token}, refresh_token = ${j.refresh_token || null},
                expires_at = ${new Date(Date.now() + (j.expires_in || 1800) * 1000)}, state = null, state_at = null, updated_at = now() where id = ${HOUSE}`;
    return back("connected");
  } catch (e) {
    console.error("kroger code exchange failed", (e as KrogerError).status, (e as KrogerError).detail);
    return back("failed");
  }
}

// ---- product shape the app uses ---------------------------------------------------------------------
function product(p: any) {
  const it = (p?.items || [])[0] || {};
  const img = (p?.images || []).find((i: any) => i.perspective === "front") || (p?.images || [])[0];
  const size = (img?.sizes || []).find((s: any) => s.size === "thumbnail") || (img?.sizes || [])[0];
  return {
    upc: String(p?.upc || ""), name: clean(p?.description, 160), brand: clean(p?.brand, 60), size: clean(it.size, 40),
    categories: (p?.categories || []).map((c: unknown) => clean(c, 40)).slice(0, 4),
    price: it.price?.regular ?? null, promo: it.price?.promo || null, stock: it.inventory?.stockLevel || null, image: size?.url || null,
  };
}

Deno.serve(async (req) => {
  if (req.method === "GET") return callback(new URL(req.url));
  if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
  if (req.method !== "POST") return json(req, 405, { error: "method" });
  if (!(await callerOk(req))) return json(req, 401, { error: "not_allowed" });
  if (!ID() || !SECRET()) return json(req, 503, { error: "not_configured" });
  let b: any = {};
  try { b = await req.json(); } catch { return json(req, 400, { error: "bad_json" }); }
  try {
    const [row] = await sql`select refresh_token, location_id, location_name from private.kroger_auth where id = ${HOUSE}`;
    switch (b.action) {
      case "status":
        return json(req, 200, { ok: true, connected: !!row?.refresh_token, store: row?.location_id ? { id: row.location_id, name: row.location_name } : null });
      case "connect": {
        const state = crypto.randomUUID();
        await sql`insert into private.kroger_auth (id, state, state_at) values (${HOUSE}, ${state}, now())
                  on conflict (id) do update set state = excluded.state, state_at = now(), updated_at = now()`;
        const q = { scope: SCOPES, response_type: "code", client_id: ID(), redirect_uri: SELF, state };
        const url = `${API}/connect/oauth2/authorize?` + Object.entries(q).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
        return json(req, 200, { ok: true, url });
      }
      case "disconnect":
        await sql`update private.kroger_auth set access_token = null, refresh_token = null, updated_at = now() where id = ${HOUSE}`;
        return json(req, 200, { ok: true });
      case "stores": {
        const zip = String(b.zip || "").trim();
        if (!/^\d{5}$/.test(zip)) return json(req, 400, { error: "zip" });
        const d = await kroger("GET", `/locations?filter.zipCode.near=${zip}&filter.radiusInMiles=15&filter.limit=20`, await appToken());
        const all = (d?.data || []).map((l: any) => ({ id: String(l.locationId), name: clean(l.name, 80), chain: clean(l.chain, 40),
          address: clean([l.address?.addressLine1, l.address?.city, l.address?.state].filter(Boolean).join(", "), 120) }));
        const ht = all.filter((l: any) => /harris/i.test(l.chain + " " + l.name));
        return json(req, 200, { ok: true, stores: ht.length ? ht : all });
      }
      case "setStore": {
        const id = String(b.id || "");
        if (!/^[0-9A-Za-z]{3,12}$/.test(id)) return json(req, 400, { error: "store" });
        await sql`insert into private.kroger_auth (id, location_id, location_name) values (${HOUSE}, ${id}, ${clean(b.name, 80)})
                  on conflict (id) do update set location_id = excluded.location_id, location_name = excluded.location_name, updated_at = now()`;
        return json(req, 200, { ok: true });
      }
      case "search": {
        if (!row?.location_id) return json(req, 409, { error: "no_store" });
        const terms = (Array.isArray(b.terms) ? b.terms : []).slice(0, 40).map((t: unknown) => clean(t, 80).split(/\s+/).slice(0, 8).join(" "));
        const tok = await appToken();
        const results: Record<string, unknown[]> = {};
        for (const term of terms) {
          if (term.length < 3) { results[term] = []; continue; }
          try {
            // Ask for more than we show, then re-rank: Kroger's order can put e.g. baby-food pouches first for "baby spinach".
            const find = async (q: string) => ((await kroger("GET", `/products?filter.term=${encodeURIComponent(q)}&filter.locationId=${row.location_id}&filter.limit=15`, tok))?.data || []).map(product);
            // Also search the name stores use ("green onions" for "scallions"), then merge.
            const alt = aliasTerm(term);
            const all = [...(await find(term)), ...(alt ? await find(alt).catch(() => []) : [])];
            const seen = new Set<string>();
            const uniq = all.filter((p: any) => p.upc && !seen.has(p.upc) && (seen.add(p.upc), true));
            results[term] = rank(term, uniq).slice(0, 6);
          } catch (e) { if ((e as KrogerError).status === 429) throw e; results[term] = []; }
        }
        return json(req, 200, { ok: true, results });
      }
      case "add": {
        const items = (Array.isArray(b.items) ? b.items : []).slice(0, 60)
          .map((x: any) => ({ upc: String(x?.upc || ""), quantity: Math.max(1, Math.min(24, Math.round(+x?.quantity || 1))), modality: b.modality === "DELIVERY" ? "DELIVERY" : "PICKUP" }))
          .filter((x: any) => /^\d{8,14}$/.test(x.upc));
        if (!items.length) return json(req, 400, { error: "nothing_to_add" });
        let tok = await userToken();
        try { await kroger("PUT", "/cart/add", tok, { items }); }
        catch (e) {
          if ((e as KrogerError).status !== 401) throw e;
          tok = await userToken(true);
          await kroger("PUT", "/cart/add", tok, { items });
        }
        return json(req, 200, { ok: true, added: items.length });
      }
      default:
        return json(req, 400, { error: "action" });
    }
  } catch (e) {
    if (e instanceof NotConnected) return json(req, 409, { error: "not_connected" });
    if (e instanceof KrogerError) {
      console.error("kroger api", e.status, e.detail);
      return json(req, 502, { error: e.status === 429 ? "busy" : e.status === 401 || e.status === 403 ? "kroger_refused" : "kroger_failed", status: e.status, detail: e.detail.slice(0, 200) });
    }
    console.error("kroger fn:", String((e as Error)?.message || e).slice(0, 300));
    return json(req, 502, { error: "kroger_failed" });
  }
});
