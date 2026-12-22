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

const AUTH = "https://app.ourskylight.com";
const API = AUTH + "/api";
const API_VERSION = "2026-05-01";
const FINGERPRINT = "92d10351-fdd0-4795-a101-89cf4fb56e27"; // fixed so Skylight sees one device, not a new one per sign-in
const HOUSE = "jake";
const FRAME = "5819224";
const LIST = "7963136";
const DATA_REPO = "Icekoph83/family-meals";
const ORIGINS = ["https://icekoph83.github.io", "http://localhost:8765", "http://127.0.0.1:8765"];
const DINNER = "10573932", LUNCH = "10573931";
const TZ = "America/New_York";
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

// ---- meal sync (replaces the computer-bound scheduled job's meal steps) -----------------------------------
// Reads data/meals.json from the private data repo with the caller's GitHub token, makes Skylight match the
// plan, and writes the Skylight ids back to the repo itself (under a database lock, so two phones syncing at
// once can't plan the same dinner twice). Rules are the README's "Skylight automation" steps 3 and 5:
// a meal with a skyId is matched to that exact sitting; when the plan moved on purpose (sitting still on
// skyDate) the sitting is moved; when someone moved or deleted it on the frame, nothing is overwritten and
// it's reported instead.
function isoDay(d: Date) { return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d); }
function addDays(iso: string, n: number) { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function tzOffset(iso: string) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "shortOffset" }).formatToParts(new Date(iso + "T17:00:00Z"));
  const m = /GMT([+-]\d+)/.exec(p.find((x) => x.type === "timeZoneName")?.value || "");
  const h = m ? +m[1] : -5;
  return (h < 0 ? "-" : "+") + String(Math.abs(h)).padStart(2, "0") + ":00";
}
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
const SENT_KINDS = new Set(["dinner", "lunch", "takeout", "leftovers"]);
const short = (s: unknown, n: number) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);

async function syncMeals(t: string) {
  const today = isoDay(new Date()), lo = addDays(today, -7), hi = addDays(today, 14);
  const meals: Record<string, any> = (await readRepo(t, "meals")).obj;
  const doc = await sky("GET", `/frames/${FRAME}/meals/sittings?date_min=${lo}&date_max=${hi}&include=meal_category`);
  const sit = new Map<string, { dates: string[]; title: string }>();
  for (const s of (doc?.data || [])) {
    const cat = String(s?.relationships?.meal_category?.data?.id || "");
    if (cat !== DINNER && cat !== LUNCH) continue;
    const dates = (s?.attributes?.instances || []).filter((d: string) => d >= lo && d <= hi);
    if (dates.length) sit.set(String(s.id), { dates, title: s?.attributes?.summary || "" });
  }
  const patch: Record<string, Record<string, unknown>> = {};
  const set = (id: string, p: Record<string, unknown>) => { patch[id] = { ...(patch[id] || {}), ...p }; };
  const report: string[] = [], claimed = new Set<string>();
  const n = { planned: 0, moved: 0, updated: 0, removed: 0, events: 0, eventsMoved: 0, eventsRemoved: 0 };
  let writes = 0; const MAX_WRITES = 40;
  const list = Object.entries(meals).sort((a, b) => String(a[1]?.date).localeCompare(String(b[1]?.date)));

  for (const [id, m] of list) {
    const d = String(m?.date || "");
    if (!(d >= lo && d <= hi)) continue;
    const sid = String(m.skyId || "");
    const wanted = m.status === "approved" && SENT_KINDS.has(m.kind || "dinner");
    const cat = m.kind === "lunch" ? LUNCH : DINNER;
    if (sid) claimed.add(sid);
    if (writes >= MAX_WRITES) break;
    // Plan dropped it on purpose (away, unapproved): take the sitting off the calendar.
    if (sid && !wanted) {
      const s = sit.get(sid);
      if (s && d >= today) { await sky("DELETE", `/frames/${FRAME}/meals/sittings/${sid}/instances/${s.dates[0]}`).catch((e) => { if (!/_404$/.test(e.message)) throw e; }); writes++; n.removed++; }
      if (d >= today) set(id, { skyId: null, skyDate: null });
      continue;
    }
    if (!wanted) continue;
    if (!sid) {
      if (d < today) continue; // never back-fill past days
      const body: any = { meal_category_id: cat, date: d, summary: short(m.title, 200) };
      if (m.note) body.note = short(m.note, 300);
      const res = await sky("POST", `/frames/${FRAME}/meals/sittings`, body); writes++;
      const nid = String(res?.data?.id || "");
      if (nid) { set(id, { skyId: nid, skyDate: d, skylightStale: false }); claimed.add(nid); n.planned++; }
      continue;
    }
    const s = sit.get(sid);
    if (!s) { if (d >= today) report.push(`${m.title} (${d}) is no longer on Skylight.`); continue; }
    const sd = s.dates[0];
    if (m.skylightStale) {
      // The dish changed (quick swap, feedback): rewrite the sitting's name and note in place, and move it if needed.
      const body: any = { summary: short(m.title, 200), note: short(m.note, 300) };
      if (sd !== d) body.date = d;
      await sky("PATCH", `/frames/${FRAME}/meals/sittings/${sid}/instances/${sd}`, body); writes++;
      set(id, { skyDate: d, skylightStale: false }); n.updated++;
      continue;
    }
    if (sd === d) continue;
    if (sd === m.skyDate) {
      await sky("PATCH", `/frames/${FRAME}/meals/sittings/${sid}/instances/${sd}`, { date: d }); writes++;
      set(id, { skyDate: d }); n.moved++;
    } else report.push(`Skylight has ${m.title} on ${sd}, the plan has it on ${d}.`);
  }
  const capped = writes >= MAX_WRITES;
  if (!capped) for (const [sid, s] of sit) if (!claimed.has(sid) && s.dates.some((x) => x >= today)) report.push(`Skylight has ${s.title} on ${s.dates[0]}, which isn't in the plan.`);

  // Make-ahead reminders: 8:00 PM the evening before, 30 minutes.
  const now = Date.now();
  for (const [id, m] of list) {
    if (writes >= MAX_WRITES) break;
    const d = String(m?.date || "");
    if (!(d >= today && d <= addDays(today, 7))) continue;
    const ev = String(m.aheadEvent || "");
    const wanted = m.status === "approved" && SENT_KINDS.has(m.kind || "dinner") && String(m.ahead || "").trim() && !m.aheadDone;
    const eve = addDays(d, -1), off = tzOffset(eve);
    const startsAt = `${eve}T20:00:00${off}`, endsAt = `${eve}T20:30:00${off}`;
    if (ev && !wanted) {
      if (!m.aheadDone) { await sky("DELETE", `/frames/${FRAME}/calendar_events/${ev}`).catch((e) => { if (!/_404$/.test(e.message)) throw e; }); writes++; n.eventsRemoved++; set(id, { aheadEvent: null, aheadEventDate: null }); }
      continue;
    }
    if (!wanted) continue;
    const body = { summary: short(`Make ahead: ${m.title}`, 200), starts_at: startsAt, ends_at: endsAt, timezone: TZ, description: short(m.ahead, 1000) };
    if (!ev) {
      if (Date.parse(endsAt) < now) continue; // the evening already passed
      const res = await sky("POST", `/frames/${FRAME}/calendar_events`, body); writes++;
      const nid = String(res?.data?.id || "");
      if (nid) { set(id, { aheadEvent: nid, aheadEventDate: d }); n.events++; }
    } else if (m.aheadEventDate && m.aheadEventDate !== d) {
      await sky("PUT", `/frames/${FRAME}/calendar_events/${ev}`, body); writes++;
      set(id, { aheadEventDate: d }); n.eventsMoved++;
    }
  }

  const ids = Object.keys(patch);
  if (ids.length) {
    await patchRepo(t, "meals", (o) => {
      let changed = false;
      for (const id of ids) {
        if (!o[id]) continue;
        for (const [k, v] of Object.entries(patch[id])) { if (v === null) { if (k in o[id]) { delete o[id][k]; changed = true; } } else if (o[id][k] !== v) { o[id][k] = v; changed = true; } }
      }
      return changed;
    }, `Skylight sync: ${ids.length} meal${ids.length === 1 ? "" : "s"}`);
  }
  await patchRepo(t, "settings", (o) => { o.syncreport = { ts: Date.now(), items: report, by: "app" }; return true; }, "Skylight sync report");
  return { ...n, report, more: writes >= MAX_WRITES };
}

// ---- grocery list follow-ups (old job's step 5b and the Skylight half of 4b) -------------------------------
// - extras typed into the Groceries tab this week that never reached Skylight: add them;
// - lines Claude's hourly task added after a quick swap (`skyQueue:true`): add them;
// - lines it re-sized (`skyRelabel:true`, already on Skylight): rename the Skylight item;
// - settings.json `skyRemove` [ids]: Skylight items of lines it dropped: delete them.
function satKey(iso: string) { const d = new Date(iso + "T12:00:00Z"); return addDays(iso, -((d.getUTCDay() + 1) % 7)); }
async function syncList(t: string) {
  const week = satKey(isoDay(new Date()));
  const shop: Record<string, any> = (await readRepo(t, "shoplist")).obj;
  const settings: Record<string, any> = (await readRepo(t, "settings")).obj;
  const base = `/frames/${FRAME}/lists/${LIST}/list_items`;
  const patch: Record<string, Record<string, unknown>> = {};
  const n = { listAdded: 0, listRenamed: 0, listRemoved: 0 };
  for (const [id, x] of Object.entries(shop)) {
    if (!x || x.kind === "check" || x.have) continue;
    const extra = x.kind === "extra" && x.week === week && !x.skySent && !x.skyItem;
    const queued = x.skyQueue && !x.skySent && !x.skyItem;
    const label = clean(x.buy || x.name);
    if ((extra || queued) && label) {
      const d = await sky("POST", base, { label });
      const nid = String(d?.data?.id ?? "");
      patch[id] = { skySent: true, skyQueue: null, ...(nid ? { skyItem: nid } : {}) }; n.listAdded++;
    } else if (x.skyQueue && (x.skySent || x.skyItem)) {
      patch[id] = { skyQueue: null }; // already on Skylight
    } else if (x.skyRelabel && x.skyItem && label) {
      await sky("PATCH", `${base}/${x.skyItem}`, { label }).catch((e) => { if (!/_404$/.test(e.message)) throw e; });
      patch[id] = { skyRelabel: null }; n.listRenamed++;
    }
  }
  const rm = (Array.isArray(settings.skyRemove) ? settings.skyRemove : []).map(String).filter((x: string) => /^\d{1,15}$/.test(x)).slice(0, 60);
  for (const id of rm) { await sky("DELETE", `${base}/${id}`).catch((e) => { if (!/_404$/.test(e.message)) throw e; }); n.listRemoved++; }
  const ids = Object.keys(patch);
  if (ids.length) await patchRepo(t, "shoplist", (o) => {
    let ch = false;
    for (const id of ids) { if (!o[id]) continue; for (const [k, v] of Object.entries(patch[id])) { if (v === null) { if (k in o[id]) { delete o[id][k]; ch = true; } } else if (o[id][k] !== v) { o[id][k] = v; ch = true; } } }
    return ch;
  }, `Skylight sync: ${ids.length} grocery line${ids.length === 1 ? "" : "s"}`);
  if (rm.length) await patchRepo(t, "settings", (o) => { const left = (o.skyRemove || []).map(String).filter((x: string) => !rm.includes(x)); if (left.length === (o.skyRemove || []).length) return false; o.skyRemove = left; return true; }, "Skylight sync: removed grocery items");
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

