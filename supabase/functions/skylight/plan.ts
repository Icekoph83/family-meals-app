// Family Meals: what the Skylight sync should change, worked out without touching Skylight or GitHub.
//
// index.ts reads the plan and the frame, calls these functions, then carries out the steps they return and
// saves the resulting ids. Keeping the decisions here, free of network calls, lets tests/skylight-plan.test.mjs
// check every rule (moves, renames, removals, reports, make-ahead reminders, grocery follow-ups) on its own.
// No Deno or Node APIs in this file.

export const DINNER = "10573932", LUNCH = "10573931";
export const TZ = "America/New_York";
const SENT_KINDS = new Set(["dinner", "lunch", "takeout", "leftovers"]);

export type Patch = Record<string, unknown>; // a value of null deletes that field
export type Sitting = { id: string; dates: string[]; title: string; cat?: string };
// One change to make. `patch` is saved on the meal (or grocery line) once the change succeeds; `idField`
// names the field that receives the new Skylight id from a create.
export type Step =
  | { type: "save"; id: string; patch: Patch }
  | { type: "sittingCreate"; id: string; body: Record<string, unknown>; patch: Patch; idField: "skyId" }
  | { type: "sittingPatch"; id: string; sid: string; date: string; body: Record<string, unknown>; patch: Patch; count: "moved" | "updated" }
  | { type: "sittingDelete"; id: string; sid: string; date: string; patch: Patch }
  | { type: "eventCreate"; id: string; body: Record<string, unknown>; patch: Patch; idField: "aheadEvent" }
  | { type: "eventPut"; id: string; ev: string; body: Record<string, unknown>; patch: Patch }
  | { type: "eventDelete"; id: string; ev: string; patch: Patch };

export const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
export const short = (s: unknown, n: number) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
export function addDays(iso: string, n: number) { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
export function isoDay(d: Date) { return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d); }
export function tzOffset(iso: string) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "shortOffset" }).formatToParts(new Date(iso + "T17:00:00Z"));
  const m = /GMT([+-]\d+)/.exec(p.find((x) => x.type === "timeZoneName")?.value || "");
  const h = m ? +m[1] : -5;
  return (h < 0 ? "-" : "+") + String(Math.abs(h)).padStart(2, "0") + ":00";
}
// The Saturday a date's week is filed under.
export function satKey(iso: string) { const d = new Date(iso + "T12:00:00Z"); return addDays(iso, -((d.getUTCDay() + 1) % 7)); }
export function syncWindow(today: string) { return { lo: addDays(today, -7), hi: addDays(today, 14) }; }

// Skylight's sittings response -> dinner and lunch sittings with their dates inside the window.
export function readSittings(doc: any, lo: string, hi: string): Map<string, Sitting> {
  const sit = new Map<string, Sitting>();
  for (const s of (doc?.data || [])) {
    const cat = String(s?.relationships?.meal_category?.data?.id || "");
    if (cat !== DINNER && cat !== LUNCH) continue;
    const dates = (s?.attributes?.instances || []).filter((d: string) => d >= lo && d <= hi);
    if (dates.length) sit.set(String(s.id), { id: String(s.id), dates, title: s?.attributes?.summary || "", cat });
  }
  return sit;
}

// Meals: a meal with a skyId is matched to that exact sitting, never by date or title.
// - plan moved it on purpose (the sitting is still on skyDate): move the sitting;
// - someone moved or deleted it on the frame: don't overwrite, report it;
// - skylightStale (the dish changed): rewrite the sitting's name and note in place;
// - away or no longer approved: take a future sitting off the calendar;
// - sittings no meal points to, today or later: report them (added by hand on the frame).
export function planMeals(meals: Record<string, any>, sit: Map<string, Sitting>, today: string, nowMs: number) {
  const { lo, hi } = syncWindow(today);
  const steps: Step[] = [], report: string[] = [], claimed = new Set<string>();
  const list = Object.entries(meals).sort((a, b) => String(a[1]?.date).localeCompare(String(b[1]?.date)));
  // Every sitting a meal already points to is taken before anything gets adopted.
  for (const [, m] of list) if (m?.skyId) claimed.add(String(m.skyId));

  for (const [id, m] of list) {
    const d = String(m?.date || "");
    if (!(d >= lo && d <= hi)) continue;
    const sid = String(m.skyId || "");
    const wanted = m.status === "approved" && SENT_KINDS.has(m.kind || "dinner");
    if (sid) claimed.add(sid);
    if (sid && !wanted) {
      if (d < today) continue;
      const s = sit.get(sid);
      if (s) steps.push({ type: "sittingDelete", id, sid, date: s.dates[0], patch: { skyId: null, skyDate: null } });
      else steps.push({ type: "save", id, patch: { skyId: null, skyDate: null } });
      continue;
    }
    if (!wanted) continue;
    if (!sid) {
      if (d < today) continue; // never back-fill past days
      const cat = m.kind === "lunch" ? LUNCH : DINNER, title = short(m.title, 200);
      // Already on Skylight (an earlier sync made it but its id was never saved): link it instead of adding another.
      const twin = [...sit.values()].find((x) => !claimed.has(x.id) && x.dates.includes(d) && (!x.cat || x.cat === cat) && norm(x.title) === norm(title));
      if (twin) { claimed.add(twin.id); steps.push({ type: "save", id, patch: { skyId: twin.id, skyDate: d, skylightStale: false } }); continue; }
      const body: Record<string, unknown> = { meal_category_id: cat, date: d, summary: title };
      if (m.note) body.note = short(m.note, 300);
      steps.push({ type: "sittingCreate", id, body, patch: { skyDate: d, skylightStale: false }, idField: "skyId" });
      continue;
    }
    const s = sit.get(sid);
    if (!s) { if (d >= today) report.push(`${m.title} (${d}) is no longer on Skylight.`); continue; }
    const sd = s.dates[0];
    if (m.skylightStale) {
      const body: Record<string, unknown> = { summary: short(m.title, 200), note: short(m.note, 300) };
      if (sd !== d) body.date = d;
      steps.push({ type: "sittingPatch", id, sid, date: sd, body, patch: { skyDate: d, skylightStale: false }, count: "updated" });
      continue;
    }
    if (sd === d) continue;
    if (sd === m.skyDate) steps.push({ type: "sittingPatch", id, sid, date: sd, body: { date: d }, patch: { skyDate: d }, count: "moved" });
    else report.push(`Skylight has ${m.title} on ${sd}, the plan has it on ${d}.`);
  }
  for (const [sid, s] of sit) if (!claimed.has(sid) && s.dates.some((x) => x >= today)) report.push(`Skylight has ${s.title} on ${s.dates[0]}, which isn't in the plan.`);

  // Make-ahead reminders: 8:00 PM the evening before, 30 minutes, for the coming week.
  for (const [id, m] of list) {
    const d = String(m?.date || "");
    if (!(d >= today && d <= addDays(today, 7))) continue;
    const ev = String(m.aheadEvent || "");
    const wanted = m.status === "approved" && SENT_KINDS.has(m.kind || "dinner") && !!String(m.ahead || "").trim() && !m.aheadDone;
    if (ev && !wanted) {
      if (!m.aheadDone) steps.push({ type: "eventDelete", id, ev, patch: { aheadEvent: null, aheadEventDate: null } });
      continue;
    }
    if (!wanted) continue;
    const eve = addDays(d, -1), off = tzOffset(eve);
    const startsAt = `${eve}T20:00:00${off}`, endsAt = `${eve}T20:30:00${off}`;
    const body = { summary: short(`Make ahead: ${m.title}`, 200), starts_at: startsAt, ends_at: endsAt, timezone: TZ, description: short(m.ahead, 1000) };
    if (!ev) {
      if (Date.parse(endsAt) < nowMs) continue; // that evening already passed
      steps.push({ type: "eventCreate", id, body, patch: { aheadEventDate: d }, idField: "aheadEvent" });
    } else if (m.aheadEventDate && m.aheadEventDate !== d) {
      steps.push({ type: "eventPut", id, ev, body, patch: { aheadEventDate: d } });
    }
  }
  return { steps, report };
}

export type ListStep =
  | { type: "save"; id: string; patch: Patch }
  | { type: "itemAdd"; id: string; label: string; patch: Patch }
  | { type: "itemRename"; id: string; item: string; label: string; patch: Patch }
  | { type: "itemDelete"; item: string };

// Grocery follow-ups: this week's typed-in extras and lines queued after a quick swap get added; re-sized
// lines get renamed; Skylight items of dropped lines (settings.skyRemove) get deleted.
export function planList(shop: Record<string, any>, settings: Record<string, any>, week: string) {
  const steps: ListStep[] = [];
  for (const [id, x] of Object.entries(shop)) {
    if (!x || x.kind === "check" || x.have) continue;
    const extra = x.kind === "extra" && x.week === week && !x.skySent && !x.skyItem;
    const queued = x.skyQueue && !x.skySent && !x.skyItem;
    const label = short(x.buy || x.name, 200);
    if ((extra || queued) && label) steps.push({ type: "itemAdd", id, label, patch: { skySent: true, skyQueue: null } });
    else if (x.skyQueue && (x.skySent || x.skyItem)) steps.push({ type: "save", id, patch: { skyQueue: null } });
    else if (x.skyRelabel && x.skyItem && label) steps.push({ type: "itemRename", id, item: String(x.skyItem), label, patch: { skyRelabel: null } });
  }
  const rm = (Array.isArray(settings?.skyRemove) ? settings.skyRemove : []).map(String).filter((x: string) => /^\d{1,15}$/.test(x)).slice(0, 60);
  for (const item of rm) steps.push({ type: "itemDelete", item });
  return { steps, removed: rm as string[] };
}

// Apply saved patches to the latest copy of a collection. Returns true if anything changed.
export function applyPatches(o: Record<string, any>, patches: Record<string, Patch>) {
  let changed = false;
  for (const [id, p] of Object.entries(patches)) {
    if (!o[id]) continue;
    for (const [k, v] of Object.entries(p)) {
      if (v === null) { if (k in o[id]) { delete o[id][k]; changed = true; } }
      else if (o[id][k] !== v) { o[id][k] = v; changed = true; }
    }
  }
  return changed;
}

// The id of a resource Skylight just created, whatever shape the reply takes
// ({data:{id}}, {data:[{id}]}, {id}, or {meal_sitting:{id}}). "" if there isn't one.
export function newId(r: any): string {
  const d = r?.data;
  const v = Array.isArray(d) ? d[0]?.id : d?.id ?? r?.id ?? r?.meal_sitting?.id ?? r?.calendar_event?.id;
  return v === undefined || v === null ? "" : String(v);
}
