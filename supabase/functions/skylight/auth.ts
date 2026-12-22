// Skylight sign-in for a Supabase Edge Function.
//
// Ported from skylight-mcp's auth-session-login.js (MIT License, Copyright (c) 2026 Chris Hall,
// https://github.com/chrischall/skylight-mcp), because that package's shared utilities don't load in
// Supabase's runtime. Same four live-verified steps: CSRF page -> password POST -> (emailed code) ->
// PKCE /oauth/authorize -> /oauth/token. One change: an emailed-code challenge is returned as plain
// data (cookies + form token) so it can be saved between two separate requests.

const CLIENT_ID = "skylight-mobile";
const SCOPE = "everything";
const REDIRECT_URI = "https://ourskylight.com/welcome";
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";
const DEVICE_PARAMS: Record<string, string> = {
  skylight_api_client_device_platform: "web",
  skylight_api_client_device_name: "unknown",
  skylight_api_client_device_os_version: "10.15.7",
  skylight_api_client_device_app_version: "unknown",
  skylight_api_client_device_hardware: "Macintosh",
  source: "js-mobile",
};

export type Tokens = { accessToken: string; refreshToken: string; expiresInMs: number };
/** An open emailed-code challenge, saved as data between requests. */
export type Challenge = { cookies: [string, string][]; formToken: string; fingerprint: string };
export class CodeRequired extends Error { constructor(public challenge: Challenge) { super("code_required"); } }
export class BadCode extends Error { constructor(public challenge: Challenge) { super("bad_code"); } }

// ---- cookies ------------------------------------------------------------------------------------------
class Jar {
  m = new Map<string, string>();
  constructor(init?: [string, string][]) { for (const [k, v] of init || []) this.m.set(k, v); }
  absorb(h: Headers) {
    // deno-lint-ignore no-explicit-any
    const list: string[] = typeof (h as any).getSetCookie === "function" ? (h as any).getSetCookie() : (h.get("set-cookie") ? h.get("set-cookie")!.split(/,(?=\s*[^;,\s]+\s*=)/) : []);
    for (const raw of list) {
      const first = raw.split(";")[0];
      const i = first.indexOf("=");
      if (i <= 0) continue;
      const name = first.slice(0, i).trim(), value = first.slice(i + 1).trim();
      const ma = /;\s*max-age\s*=\s*(-?\d+)/i.exec(raw);
      const ex = /;\s*expires\s*=\s*([^;]+)/i.exec(raw);
      const dead = (ma && Number(ma[1]) <= 0) || (ex && Date.parse(ex[1]) < Date.parse("2000-01-01"));
      if (dead) { this.m.delete(name); continue; }
      if (!value) continue;
      this.m.set(name, value);
    }
  }
  header() { return [...this.m.entries()].map(([k, v]) => `${k}=${v}`).join("; "); }
  dump(): [string, string][] { return [...this.m.entries()]; }
}

function b64url(bytes: Uint8Array) {
  let s = ""; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

function csrf(html: string, where: string) {
  const form = html.match(/<[^>]*\bname\s*=\s*["']authenticity_token["'][^>]*\bvalue\s*=\s*["']([^"']+)["']/i)
    ?? html.match(/<[^>]*\bvalue\s*=\s*["']([^"']+)["'][^>]*\bname\s*=\s*["']authenticity_token["']/i);
  if (form) return form[1];
  const meta = html.match(/<meta[^>]*\bname\s*=\s*["']csrf-token["'][^>]*\bcontent\s*=\s*["']([^"']+)["']/i)
    ?? html.match(/<meta[^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*\bname\s*=\s*["']csrf-token["']/i);
  if (meta) return meta[1];
  throw new Error(`skylight_login_page_changed (${where})`);
}

function redirectPath(res: Response, reqUrl: string, base: string): string | null {
  const loc = res.headers.get("location");
  if (res.status < 300 || res.status >= 400 || !loc) return null;
  const d = new URL(loc, reqUrl);
  if (d.origin !== new URL(base).origin || d.username || d.password) throw new Error("skylight_unsafe_redirect");
  return d.pathname;
}

function ctx(base: string, jar: Jar) {
  const headers = (extra: Record<string, string> = {}) => {
    const h: Record<string, string> = { "User-Agent": USER_AGENT, ...extra };
    const c = jar.header(); if (c) h["Cookie"] = c;
    return h;
  };
  const get = async (url: string) => { const r = await fetch(url, { redirect: "manual", headers: headers() }); jar.absorb(r.headers); return r; };
  return { headers, get };
}

/** Step 1-2. Resolves with tokens, or throws CodeRequired with a saveable challenge. */
export async function login(base: string, email: string, password: string, fingerprint: string): Promise<Tokens> {
  const jar = new Jar();
  const c = ctx(base, jar);
  const s1 = await c.get(`${base}/auth/session/new`);
  const token = csrf(await s1.text(), "/auth/session/new");
  const s2 = await fetch(`${base}/auth/session`, {
    method: "POST", redirect: "manual",
    headers: c.headers({ "Content-Type": "application/x-www-form-urlencoded", Origin: base, Referer: `${base}/auth/session/new` }),
    body: new URLSearchParams({ authenticity_token: token, email, password }).toString(),
  });
  jar.absorb(s2.headers);
  const p = redirectPath(s2, `${base}/auth/session`, base);
  if (p === "/auth/session/success") return finish(base, jar, fingerprint);
  if (p?.startsWith("/auth/session/new")) throw new Error("skylight_credentials_rejected");
  if (p?.startsWith("/auth/mfa_challenge")) {
    const start = new URL(s2.headers.get("location")!, `${base}/auth/session`).href;
    const formToken = await loadCodeForm(base, jar, start);
    throw new CodeRequired({ cookies: jar.dump(), formToken, fingerprint });
  }
  if (p === null && /\bname\s*=\s*["']password["']/i.test(await s2.text().catch(() => ""))) throw new Error("skylight_credentials_rejected");
  throw new Error(`skylight_login_step2_${s2.status}`);
}

async function loadCodeForm(base: string, jar: Jar, url: string) {
  const c = ctx(base, jar);
  let next = url;
  for (let hop = 0; hop < 4; hop++) {
    const r = await c.get(next);
    const p = redirectPath(r, next, base);
    if (p === null) return csrf(await r.text(), "/auth/mfa_challenge/new");
    if (p.startsWith("/auth/session/new")) throw new Error("skylight_signin_expired");
    next = new URL(r.headers.get("location")!, next).href;
  }
  throw new Error("skylight_too_many_redirects");
}

/** Finish a sign-in with the emailed 6-digit code. Throws BadCode (with the updated challenge) on a wrong code. */
export async function submitCode(base: string, ch: Challenge, code: string): Promise<Tokens> {
  const jar = new Jar(ch.cookies);
  const c = ctx(base, jar);
  const r = await fetch(`${base}/auth/mfa_challenge`, {
    method: "POST", redirect: "manual",
    headers: c.headers({ "Content-Type": "application/x-www-form-urlencoded", Origin: base, Referer: `${base}/auth/mfa_challenge/new` }),
    body: new URLSearchParams({ authenticity_token: ch.formToken, code }).toString(),
  });
  jar.absorb(r.headers);
  const p = redirectPath(r, `${base}/auth/mfa_challenge`, base);
  if (p === "/auth/session/success") return finish(base, jar, ch.fingerprint);
  if (p?.startsWith("/auth/mfa_challenge")) {
    const formToken = await loadCodeForm(base, jar, `${base}${p}`);
    throw new BadCode({ cookies: jar.dump(), formToken, fingerprint: ch.fingerprint });
  }
  if (p?.startsWith("/auth/session/new")) throw new Error("skylight_signin_expired");
  throw new Error(`skylight_code_step_${r.status}`);
}

/** Steps 3-4: trade the signed-in session for an authorization code, then tokens. */
async function finish(base: string, jar: Jar, fingerprint: string): Promise<Tokens> {
  const c = ctx(base, jar);
  const { verifier, challenge } = await pkce();
  let next: string | null = `${base}/oauth/authorize?client_id=${CLIENT_ID}&response_type=code&scope=${SCOPE}` +
    `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&code_challenge=${challenge}&code_challenge_method=S256`;
  let code: string | null = null, last = 0;
  for (let hop = 0; next && hop < 4; hop++) {
    const r = await c.get(next);
    last = r.status;
    const loc = r.headers.get("location");
    if (r.status < 300 || r.status >= 400 || !loc) break;
    const d = new URL(loc, next);
    if (d.username || d.password || d.hash) throw new Error("skylight_unsafe_redirect");
    const cb = new URL(REDIRECT_URI);
    if (d.origin === cb.origin && d.pathname === cb.pathname) { code = d.searchParams.get("code"); break; }
    if (d.protocol !== "https:" || d.origin !== new URL(base).origin) throw new Error("skylight_unsafe_redirect");
    next = d.href;
  }
  if (!code) throw new Error(`skylight_no_auth_code_${last}`);
  const r = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code", client_id: CLIENT_ID, scope: SCOPE,
      skylight_api_client_device_fingerprint: fingerprint, ...DEVICE_PARAMS,
      redirect_uri: REDIRECT_URI, code, code_verifier: verifier,
    }).toString(),
  });
  return tokens(r);
}

async function tokens(r: Response): Promise<Tokens> {
  const t = await r.text();
  let j: Record<string, unknown> = {};
  try { j = JSON.parse(t); } catch { throw new Error(`skylight_token_${r.status}`); }
  if (!r.ok || !j.access_token) throw new Error(`skylight_token_${r.status}`);
  return {
    accessToken: String(j.access_token),
    refreshToken: String(j.refresh_token ?? ""),
    expiresInMs: (typeof j.expires_in === "number" ? j.expires_in : 604800) * 1000,
  };
}

/** Refresh grant. Skylight rotates the refresh token on every use, so save the new one. */
export async function refresh(base: string, refreshToken: string): Promise<Tokens> {
  const r = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: CLIENT_ID }).toString(),
  });
  return tokens(r);
}

