// Family Meals: live Skylight sync (grocery list, and since Dec 22 dinners, lunches and make-ahead reminders).
//
// The app calls this the moment someone adds, edits, checks off or removes a grocery item, so the
// Skylight frame updates in seconds instead of waiting for the scheduled sync on Jake's computer.
//
// Skylight has no official API. Sign-in (auth.ts) is ported from the MIT-licensed skylight-mcp library
// (https://github.com/chrischall/skylight-mcp), the same one Jake's computer runs. This function keeps
// its OWN Skylight session (its own refresh token), stored in private.sky_tokens, which only the
// database owner can read. The Skylight email and password live in this function's secrets
// (SKYLIGHT_EMAIL / SKYLIGHT_PASSWORD), set by Jake in the Supabase dashboard; they never reach the app.
//
// Callers prove who they are with the GitHub token the household app already holds: it must have push
// access to the private data repo. Nothing else can call the Skylight actions.

import { login, refresh, submitCode, CodeRequired, BadCode, type Challenge } from "./auth.ts";
import postgres from "npm:postgres@3.4.5";
import { planMeals, planList, readSittings, applyPatches, syncWindow, isoDay, satKey, type Patch, newId, norm } from "./plan.ts";

const AUTH = "https://app.ourskylight.com";
const API = AUTH + "/api";
const API_VERSION = "2026-05-01";
const FINGERPRINT = "92d10351-fdd0-4795-a101-89cf4fb56e27"; // fixed so Skylight sees one device, not a new one per sign-in
const HOUSE = "jake";
const FRAME = "5819224";
const LIST = "7963136";
const DATA_REPO = "Icekoph83/family-meals";
const ORIGINS = ["https://icekoph83.github.io", "http://localhost:8765", "http://127.0.0.1:8765"];
const CODE_WAIT_MS = 15 * 60_000; // an emailed code is accepted for up to 15 minutes

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 2, idle_timeout: 20 });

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

// ---- caller check: a GitHub token with push access to the private data repo -------------------------
const okTokens = new Map<string, number>(); // sha256(token) -> expiry ms
async function sha(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function callerOk(req: Request): Promise<boolean> {
  const t = (req.headers.get("x-gh-token") || "").trim();
  if (!t || t.length > 300) return false;
  const h = await sha(t);
  if ((okTokens.get(h) || 0) > Date.now()) return true;
  const r = await fetch(`https://api.github.com/repos/${DATA_REPO}`, {
    headers: { Authorization: `Bearer ${t}`, Accept: "application/vnd.github+json", "User-Agent": "family-meals-skylight" },
  });
  if (!r.ok) return false;
  const j = await r.json().catch(() => ({}));
  if (!(j?.permissions?.push)) return false;
  okTokens.set(h, Date.now() + 10 * 60_000);
  return true;
}

// ---- Skylight session ----------------------------------------------------------------------------------
type Tok = { accessToken: string; refreshToken: string; expiresInMs: number };
class NeedCode extends Error {}

async function save(t: Tok, tx = sql) {
  await tx`insert into private.sky_tokens (id, access_token, refresh_token, expires_at, updated_at)
           values (${HOUSE}, ${t.accessToken}, ${t.refreshToken}, ${new Date(Date.now() + t.expiresInMs)}, now())
           on conflict (id) do update set access_token = excluded.access_token,
             refresh_token = case when excluded.refresh_token <> '' then excluded.refresh_token else private.sky_tokens.refresh_token end,
             expires_at = excluded.expires_at, updated_at = now()`;
}

// Start a password sign-in. If Skylight emails a code, save the half-finished sign-in (its cookies and
// form token) so the "code" action can finish it in a later request.
async function startLogin(): Promise<"ok" | "code"> {
  const email = Deno.env.get("SKYLIGHT_EMAIL"), password = Deno.env.get("SKYLIGHT_PASSWORD");
  if (!email || !password) throw new Error("not_configured");
  try {
    await save(await login(AUTH, email, password, FINGERPRINT));
    await sql`delete from private.sky_login where id = ${HOUSE}`;
    return "ok";
  } catch (e) {
    if (!(e instanceof CodeRequired)) throw e;
    await saveChallenge(e.challenge);
    return "code";
  }
}
async function saveChallenge(ch: Challenge, note: string | null = null) {
  await sql`insert into private.sky_login (id, state, code, started_at, note, challenge)
            values (${HOUSE}, 'waiting', null, now(), ${note}, ${sql.json(ch)})
            on conflict (id) do update set state = 'waiting', code = null, note = ${note}, challenge = ${sql.json(ch)},
              started_at = case when ${note === null} then now() else private.sky_login.started_at end`;
}

// A valid access token, refreshing under an advisory lock so two calls never spend the same
// (single-use, rotating) refresh token.
async function accessToken(force = false): Promise<string> {
  return await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(724519)`;
    const [row] = await tx`select access_token, refresh_token, expires_at from private.sky_tokens where id = ${HOUSE}`;
    if (row && !force && new Date(row.expires_at).getTime() > Date.now() + 60_000) return row.access_token as string;
    if (row?.refresh_token) {
      try {
        const t = await refresh(AUTH, row.refresh_token);
        await save(t, tx);
        return t.accessToken;
      } catch (_) { /* fall through to a fresh sign-in */ }
    }
    throw new NeedCode("signin");
  }) as string;
}

// Signed out (first run, or the refresh token was revoked): try a password sign-in once. If Skylight
// wants an emailed code, the app is told to ask for it.
let triedLogin = false;
async function token(force: boolean): Promise<string> {
  try { return await accessToken(force); }
  catch (e) {
    if (!(e instanceof NeedCode) || triedLogin) throw e;
    triedLogin = true;
    if ((await startLogin()) === "ok") return await accessToken(false);
    throw new NeedCode("code");
  }
}

async function sky(method: string, path: string, body?: unknown, retried = false): Promise<any> {
  const tok = await token(retried);
  const r = await fetch(API + path, {
    method,
    headers: {
      Authorization: `Bearer ${tok}`,
      "skylight-api-version": API_VERSION,
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401 && !retried) return sky(method, path, body, true);
  const text = await r.text();
  if (!r.ok) throw new Error(`skylight_${r.status}`);
  return text ? JSON.parse(text) : null;
}

const clean = (s: unknown) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 200);

// ---- sync: plan.ts decides what to change, this carries it out ---------------------------------------------
// Reads data/meals.json (and shoplist/settings) from the private data repo with the caller's GitHub token,
// makes Skylight match the plan, and writes the Skylight ids back to the repo itself, under a database lock
// so two phones syncing at once can't plan the same dinner twice.
const ghHeaders = (t: string, extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${t}`, Accept: "application/vnd.github+json", "User-Agent": "family-meals-skylight", ...extra });
function b64decode(s: string) { const bin = atob(s.replace(/\n/g, "")); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new TextDecoder().decode(u); }
function b64encode(s: string) { const u = new TextEncoder().encode(s); let bin = ""; for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(bin); }
async function readRepo(t: string, name: string): Promise<{ obj: any; sha: string }> {
  const r = await fetch(`https://api.github.com/repos/${DATA_REPO}/contents/data/${name}.json?ref=main`, { headers: ghHeaders(t), cache: "no-store" });
  if (r.status === 404) return { obj: {}, sha: "" };
  if (!r.ok) throw new Error(`github_${r.status}`);
  const j = await r.json();
  return { obj: JSON.parse(b64decode(j.content || "") || "{}"), sha: j.sha };
}
// Apply fn to the latest copy of data/<name>.json and save it, retrying when the app saved in between.
async function patchRepo(t: string, name: string, fn: (o: any) => boolean, message: string) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { obj, sha } = await readRepo(t, name);
    if (!fn(obj)) return;
    const body: any = { message, content: b64encode(JSON.stringify(obj, null, 1)), branch: "main" };
    if (sha) body.sha = sha;
    const r = await fetch(`https://api.github.com/repos/${DATA_REPO}/contents/data/${name}.json`, { method: "PUT", headers: ghHeaders(t, { "Content-Type": "application/json" }), body: JSON.stringify(body) });
    if (r.ok) return;
    if (r.status !== 409 && r.status !== 422) throw new Error(`github_save_${r.status}`);
    await new Promise((z) => setTimeout(z, 400 + attempt * 600));
  }
  throw new Error("github_save_conflict");
}
const ignore404 = (e: Error) => { if (!/_404$/.test(e.message)) throw e; };
const MAX_WRITES = 40; // per sync; the app runs another sync when `more` comes back true

async function syncMeals(t: string) {
  const today = isoDay(new Date()), { lo, hi } = syncWindow(today);
  const meals: Record<string, any> = (await readRepo(t, "meals")).obj;
  const doc = await sky("GET", `/frames/${FRAME}/meals/sittings?date_min=${lo}&date_max=${hi}&include=meal_category`);
  const { steps, report } = planMeals(meals, readSittings(doc, lo, hi), today, Date.now());
  const patches: Record<string, Patch> = {};
  const save = (id: string, p: Patch) => { patches[id] = { ...(patches[id] || {}), ...p }; };
  const n = { planned: 0, moved: 0, updated: 0, removed: 0, events: 0, eventsMoved: 0, eventsRemoved: 0 };
  let writes = 0;
  const lost: any[] = [];   // sittings created whose id the reply didn't carry: found by day and name below
  for (const s of steps) {
    if (s.type === "save") { save(s.id, s.patch); continue; }
    if (writes >= MAX_WRITES) break;
    writes++;
    const base = `/frames/${FRAME}`;
    if (s.type === "sittingCreate") {
      const r = await sky("POST", `${base}/meals/sittings`, s.body); const nid = newId(r); n.planned++;
      if (nid) save(s.id, { ...s.patch, [s.idField]: nid });
      else { console.warn("skylight: sitting created without an id in the reply; keys:", Object.keys(r || {}).join(","), "data:", Array.isArray(r?.data) ? "array" : typeof r?.data); lost.push(s); }
    }
    else if (s.type === "sittingPatch") { await sky("PATCH", `${base}/meals/sittings/${s.sid}/instances/${s.date}`, s.body); save(s.id, s.patch); n[s.count]++; }
    else if (s.type === "sittingDelete") { await sky("DELETE", `${base}/meals/sittings/${s.sid}/instances/${s.date}`).catch(ignore404); save(s.id, s.patch); n.removed++; }
    else if (s.type === "eventCreate") { const r = await sky("POST", `${base}/calendar_events`, s.body); const nid = newId(r); if (nid) { save(s.id, { ...s.patch, [s.idField]: nid }); n.events++; } else console.warn("skylight: event created without an id in the reply"); }
    else if (s.type === "eventPut") { await sky("PUT", `${base}/calendar_events/${s.ev}`, s.body); save(s.id, s.patch); n.eventsMoved++; }
    else if (s.type === "eventDelete") { await sky("DELETE", `${base}/calendar_events/${s.ev}`).catch(ignore404); save(s.id, s.patch); n.eventsRemoved++; }
  }
  if (lost.length) {
    const again = readSittings(await sky("GET", `/frames/${FRAME}/meals/sittings?date_min=${lo}&date_max=${hi}&include=meal_category`), lo, hi);
    const taken = new Set<string>(Object.values(meals).map((m: any) => String(m?.skyId || "")).filter(Boolean));
    for (const p of Object.values(patches)) if (p.skyId) taken.add(String(p.skyId));
    for (const s of lost) {
      const hit = [...again.values()].find((x) => !taken.has(x.id) && x.dates.includes(String(s.body.date)) && norm(x.title) === norm(s.body.summary));
      if (hit) { taken.add(hit.id); save(s.id, { ...s.patch, skyId: hit.id }); }
    }
  }
  const ids = Object.keys(patches);
  if (ids.length) await patchRepo(t, "meals", (o) => applyPatches(o, patches), `Skylight sync: ${ids.length} meal${ids.length === 1 ? "" : "s"}`);
  await patchRepo(t, "settings", (o) => { o.syncreport = { ts: Date.now(), items: report, by: "app" }; return true; }, "Skylight sync report");
  return { ...n, report, more: writes >= MAX_WRITES && steps.filter((s) => s.type !== "save").length > writes };
}

async function syncList(t: string) {
  const shop: Record<string, any> = (await readRepo(t, "shoplist")).obj;
  const settings: Record<string, any> = (await readRepo(t, "settings")).obj;
  const { steps, removed } = planList(shop, settings, satKey(isoDay(new Date())));
  const base = `/frames/${FRAME}/lists/${LIST}/list_items`;
  const patches: Record<string, Patch> = {};
  const n = { listAdded: 0, listRenamed: 0, listRemoved: 0 };
  for (const s of steps) {
    if (s.type === "save") patches[s.id] = s.patch;
    else if (s.type === "itemAdd") { const d = await sky("POST", base, { label: s.label }); const nid = String(d?.data?.id ?? ""); patches[s.id] = { ...s.patch, ...(nid ? { skyItem: nid } : {}) }; n.listAdded++; }
    else if (s.type === "itemRename") { await sky("PATCH", `${base}/${s.item}`, { label: s.label }).catch(ignore404); patches[s.id] = s.patch; n.listRenamed++; }
    else if (s.type === "itemDelete") { await sky("DELETE", `${base}/${s.item}`).catch(ignore404); n.listRemoved++; }
  }
  const ids = Object.keys(patches);
  if (ids.length) await patchRepo(t, "shoplist", (o) => applyPatches(o, patches), `Skylight sync: ${ids.length} grocery line${ids.length === 1 ? "" : "s"}`);
  if (removed.length) await patchRepo(t, "settings", (o) => { const left = (o.skyRemove || []).map(String).filter((x: string) => !removed.includes(x)); if (left.length === (o.skyRemove || []).length) return false; o.skyRemove = left; return true; }, "Skylight sync: removed grocery items");
  return n;
}

// ---- handler -------------------------------------------------------------------------------------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
  if (req.method !== "POST") return json(req, 405, { error: "method" });
  if (!(await callerOk(req))) return json(req, 401, { error: "not_allowed" });
  triedLogin = false;
  let b: any = {};
  try { b = await req.json(); } catch { return json(req, 400, { error: "bad_json" }); }
  const base = `/frames/${FRAME}/lists/${LIST}/list_items`;
  try {
    switch (b.action) {
      case "status": {
        const [t] = await sql`select expires_at, updated_at from private.sky_tokens where id = ${HOUSE}`;
        const [l] = await sql`select state, note, started_at from private.sky_login where id = ${HOUSE}`;
        const waiting = l?.state === "waiting" && Date.now() - new Date(l.started_at).getTime() < CODE_WAIT_MS;
        return json(req, 200, { ok: true, configured: !!Deno.env.get("SKYLIGHT_EMAIL"), signedIn: !!t, waitingForCode: waiting, login: l ? { state: l.state, note: l.note } : null });
      }
      case "signin": {
        const r = await startLogin();
        return json(req, 200, { ok: true, signedIn: r === "ok", needCode: r === "code" });
      }
      case "code": {
        const code = String(b.code || "").replace(/\s+/g, "");
        if (!/^\d{6}$/.test(code)) return json(req, 400, { error: "code_format" });
        const [l] = await sql`select challenge, started_at from private.sky_login where id = ${HOUSE} and state = 'waiting'`;
        if (!l?.challenge || Date.now() - new Date(l.started_at).getTime() > CODE_WAIT_MS) return json(req, 409, { error: "no_signin_waiting" });
        try {
          await save(await submitCode(AUTH, l.challenge as Challenge, code));
          await sql`delete from private.sky_login where id = ${HOUSE}`;
          return json(req, 200, { ok: true, signedIn: true });
        } catch (e) {
          if (e instanceof BadCode) { await saveChallenge(e.challenge, "bad_code"); return json(req, 400, { error: "bad_code" }); }
          await sql`delete from private.sky_login where id = ${HOUSE}`;
          throw e;
        }
      }
      case "add": {
        const items = (Array.isArray(b.items) ? b.items : []).slice(0, 60);
        const out: { key: string; id: string | null; error?: string }[] = [];
        for (const it of items) {
          const label = clean(it?.label);
          if (!label) { out.push({ key: String(it?.key || ""), id: null, error: "empty" }); continue; }
          try {
            const d = await sky("POST", base, { label });
            out.push({ key: String(it?.key || ""), id: String(d?.data?.id ?? "") || null });
          } catch (e) {
            if (e instanceof NeedCode) throw e;
            out.push({ key: String(it?.key || ""), id: null, error: (e as Error).message });
          }
        }
        return json(req, 200, { ok: true, items: out });
      }
      case "update": {
        const id = String(b.id || "");
        if (!/^\d{1,15}$/.test(id)) return json(req, 400, { error: "id" });
        const patch: Record<string, string> = {};
        if (b.label !== undefined) patch.label = clean(b.label);
        if (b.status === "completed" || b.status === "pending") patch.status = b.status;
        if (!Object.keys(patch).length) return json(req, 400, { error: "nothing_to_change" });
        await sky("PATCH", `${base}/${id}`, patch);
        return json(req, 200, { ok: true });
      }
      case "delete": {
        const ids = (Array.isArray(b.ids) ? b.ids : []).map(String).filter((x: string) => /^\d{1,15}$/.test(x)).slice(0, 60);
        const done: string[] = [];
        for (const id of ids) {
          try { await sky("DELETE", `${base}/${id}`); done.push(id); }
          catch (e) { if (e instanceof NeedCode) throw e; if ((e as Error).message === "skylight_404") done.push(id); }
        }
        return json(req, 200, { ok: true, deleted: done });
      }
      case "sync": {
        // One sync at a time across every phone: a second caller waits its turn instead of planning twice.
        const tok = (req.headers.get("x-gh-token") || "").trim();
        const res = await sql.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(58192240)`;
          const meals = await syncMeals(tok);
          return { ...meals, ...(await syncList(tok)) };
        });
        return json(req, 200, { ok: true, ...res });
      }
      default:
        return json(req, 400, { error: "action" });
    }
  } catch (e) {
    if (e instanceof NeedCode) return json(req, 409, { error: "signin_needed", needCode: e.message === "code" });
    const m = (e as Error)?.message || String(e);
    if (m === "not_configured") return json(req, 503, { error: "not_configured" });
    console.error("skylight fn:", m.slice(0, 300));
    return json(req, 502, { error: "skylight_unreachable" });
  }
});

