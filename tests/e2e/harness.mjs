// Browser test harness: serves the app from this repo, fakes GitHub (the data repo), the Skylight function and
// the recipe-import function, and opens the app signed in the way a household phone is. All data here is made
// up for tests (tests/e2e/fixtures.mjs); nothing reaches the network.
import { chromium } from "playwright";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".png": "image/png", ".json": "application/json", ".webmanifest": "application/json" };
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };

export async function startApp({ data, sky = {}, imp = {}, kr = null, rc = null, ask = null, at = "", viewport = { width: 420, height: 900 } } = {}) {
  const server = http.createServer((q, s) => {
    let p = decodeURIComponent(q.url.split("?")[0]);
    if (p.endsWith("/")) p += "index.html";
    const f = path.join(ROOT, p);
    if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { s.writeHead(404); return s.end(); }
    s.writeHead(200, { "content-type": TYPES[path.extname(f)] || "text/plain" });
    s.end(fs.readFileSync(f));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${server.address().port}/`;

  const store = {}; for (const [k, v] of Object.entries(data || {})) store[k] = JSON.stringify(v, null, 1);
  const calls = { sky: [], imp: [], kr: [], rc: [], ask: [], photos: [], saves: [] };
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH, args: ["--no-sandbox"] } : {});
  const ctx = await browser.newContext({ viewport, serviceWorkers: "block" });
  await ctx.addInitScript(() => { localStorage.setItem("fm:token", "test"); localStorage.setItem("fm:backend", "gh"); localStorage.setItem("fm:who", "jake");
    localStorage.setItem("fm:pmSnooze", String(Date.now() + 864e5)); }); // the after-8 PM "update the pantry" popup, as if Later was tapped
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });

  await page.route("**/*", async (r) => {
    const req = r.request(), u = req.url();
    if (u.startsWith(base)) return r.continue();
    if (req.method() === "OPTIONS") return r.fulfill({ status: 204, headers: CORS });
    const json = (status, body) => r.fulfill({ status, contentType: "application/json", headers: CORS, body: JSON.stringify(body) });
    if (u.includes("api.github.com")) {
      if (/contents\/photos\//.test(u) && req.method() === "PUT") { calls.photos.push(u.split("/contents/")[1]); return json(201, { content: { sha: "p" } }); }
      const m = /contents\/data\/([a-z]+)\.json/.exec(u);
      if (!m) return json(u.includes("/contents/") ? 404 : 200, u.includes("/contents/") ? {} : { permissions: { push: true } });
      if (req.method() === "PUT") {
        const body = JSON.parse(req.postData());
        store[m[1]] = Buffer.from(body.content, "base64").toString("utf8");
        calls.saves.push(m[1]);
        return json(200, { content: { sha: "s" + Date.now() } });
      }
      if (!(m[1] in store)) return json(404, {});
      return json(200, { content: Buffer.from(store[m[1]], "utf8").toString("base64"), sha: "s" });
    }
    if (u.includes("/functions/v1/skylight")) {
      const body = JSON.parse(req.postData() || "{}");
      calls.sky.push(body);
      const reply = typeof sky === "function" ? sky(body) : sky[body.action];
      return json(reply?.status || 200, reply?.body || reply || { ok: true });
    }
    if (u.includes("/functions/v1/receipt")) {
      const body = JSON.parse(req.postData() || "{}");
      calls.rc.push(body);
      const reply = rc ? rc(body, store) : (body.action === "inbox" ? { ok: true, processed: [] } : { status: 502, body: { error: "failed" } });
      if (reply?.delay) await new Promise((z) => setTimeout(z, reply.delay));
      return json(typeof reply?.status === "number" ? reply.status : 200, typeof reply?.status === "number" && reply.body ? reply.body : reply);
    }
    if (u.includes("/functions/v1/ask")) {
      const body = JSON.parse(req.postData() || "{}");
      calls.ask.push(body);
      const reply = ask ? ask(body) : { status: 503, body: { error: "not_configured" } };
      if (reply?.delay) await new Promise((z) => setTimeout(z, reply.delay));
      return json(typeof reply?.status === "number" ? reply.status : 200, typeof reply?.status === "number" && reply.body ? reply.body : reply);
    }
    if (u.includes("/functions/v1/kroger")) {
      const body = JSON.parse(req.postData() || "{}");
      calls.kr.push(body);
      const reply = kr ? kr(body, base) : { status: 503, body: { error: "not_configured" } };
      return json(typeof reply?.status === "number" ? reply.status : 200, typeof reply?.status === "number" && reply.body ? reply.body : reply);
    }
    if (u.includes("/functions/v1/recipe-import")) {
      const body = JSON.parse(req.postData() || "{}");
      calls.imp.push(body);
      const reply = typeof imp === "function" ? imp(body, calls.imp.length) : imp;
      return json(typeof reply?.status === "number" ? reply.status : 200, typeof reply?.status === "number" && reply.body ? reply.body : reply);
    }
    return r.fulfill({ status: 404, body: "" });
  });

  await page.goto(base + at);
  await page.waitForSelector(".tab");
  await page.waitForTimeout(800);
  return {
    page, calls, errors, base,
    data: (name) => (store[name] ? JSON.parse(store[name]) : null),
    async tab(name) { await page.locator(".tab", { hasText: name }).first().click(); await page.waitForTimeout(400); },
    async close() { await browser.close(); server.close(); },
  };
}

// A 1x1 white PNG, for photo-import tests.
export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC", "base64");
