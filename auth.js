// Invite-only accounts for the helper itself: scrypt passwords, httpOnly session cookies,
// personal API tokens (for the userscript), per-user data directories.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { als } from "./ctx.js";

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const eq = (a = "", b = "") => { const x = Buffer.from(sha(a)), y = Buffer.from(sha(b)); return crypto.timingSafeEqual(x, y); };
const USER_RE = /^[a-z0-9_-]{3,32}$/;
const DAY = 864e5;

export function mountAuth(app, { setupCode, dataDir, makeStore }) {
  fs.mkdirSync(path.join(dataDir, "u"), { recursive: true, mode: 0o700 });
  const UF = path.join(dataDir, "users.json"), SF = path.join(dataDir, "sessions.json");
  const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
  const wr = (f, d) => fs.writeFileSync(f, JSON.stringify(d), { mode: 0o600 });
  const U = () => rd(UF, { users: {}, invites: {}, tokens: {}, secret: "" });
  const saveU = (d) => wr(UF, d);
  if (!U().secret) saveU({ ...U(), secret: crypto.randomBytes(32).toString("hex") });
  let sessions = rd(SF, {});
  const saveS = () => wr(SF, sessions);

  const hashPw = (pw, salt = crypto.randomBytes(16).toString("hex")) =>
    ({ salt, hash: crypto.scryptSync(pw, salt, 64).toString("hex") });
  const checkPw = (pw, u) => {
    const h = Buffer.from(crypto.scryptSync(pw, u.salt, 64).toString("hex")), g = Buffer.from(u.hash);
    return h.length === g.length && crypto.timingSafeEqual(h, g);
  };

  const cookie = (req, n) => (req.headers.cookie || "").split(/;\s*/).map((c) => c.split("=")).find(([k]) => k === n)?.[1];
  const setSession = (req, res, user) => {
    const sid = crypto.randomBytes(32).toString("hex");
    sessions[sha(sid)] = { user, exp: Date.now() + 30 * DAY };
    for (const [k, v] of Object.entries(sessions)) if (v.exp < Date.now()) delete sessions[k];
    saveS();
    res.append("Set-Cookie", `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}${req.secure ? "; Secure" : ""}`);
  };

  // login throttling: 5 failures per ip+user -> 60s lockout
  const fails = new Map();
  const throttled = (k) => { const f = fails.get(k); return f && f.n >= 5 && Date.now() - f.t < 60e3; };
  const failed = (k) => { const f = fails.get(k) || { n: 0 }; fails.set(k, { n: f.n + 1, t: Date.now() }); };

  const csrf = (req, res) => {
    if (req.get("x-csrf") !== "1") { res.status(403).json({ error: "missing x-csrf header" }); return false; }
    return true;
  };

  function identify(req) {
    const m = (req.get("authorization") || "").match(/^Bearer (\S+)$/);
    if (m) { const u = U().tokens[sha(m[1])]; return u ? { user: u, bearer: true } : null; }
    const s = sessions[sha(cookie(req, "sid") || "")];
    return s && s.exp > Date.now() ? { user: s.user, bearer: false } : null;
  }

  // middleware: authenticate, enforce CSRF header for cookie-based writes, set per-user context
  const requireUser = (req, res, next) => {
    const id = identify(req);
    if (!id) return res.status(401).json({ error: "login required" });
    if (!id.bearer && !["GET", "HEAD"].includes(req.method) && !csrf(req, res)) return;
    req.user = id.user; req.bearer = id.bearer;
    const dir = path.join(dataDir, "u", id.user);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    als.run(makeStore(id.user, dir), next);
  };

  app.post("/auth/register", (req, res) => {
    if (!csrf(req, res)) return;
    const { username = "", password = "", invite = "" } = req.body || {};
    const name = String(username).toLowerCase();
    if (!USER_RE.test(name)) return res.status(400).json({ error: "username: 3-32 chars, a-z 0-9 _ -" });
    if (String(password).length < 10 || password.length > 200) return res.status(400).json({ error: "password must be at least 10 characters" });
    const d = U(), first = !Object.keys(d.users).length;
    if (first) { if (!eq(invite, setupCode)) return res.status(403).json({ error: "bad setup code" }); }
    else { const inv = d.invites[sha(invite)]; if (!inv || inv.exp < Date.now()) return res.status(403).json({ error: "invalid or expired invite" }); delete d.invites[sha(invite)]; }
    if (d.users[name]) return res.status(409).json({ error: "username taken" });
    d.users[name] = { ...hashPw(password), admin: first, created: Date.now() };
    saveU(d); setSession(req, res, name);
    res.json({ ok: true, user: name, admin: first });
  });

  app.post("/auth/login", (req, res) => {
    if (!csrf(req, res)) return;
    const name = String(req.body?.username || "").toLowerCase(), key = `${req.ip}|${name}`;
    if (throttled(key)) return res.status(429).json({ error: "too many attempts, wait a minute" });
    const u = U().users[name];
    const ok = u ? checkPw(String(req.body?.password || ""), u) : (hashPw("x"), false); // equalize timing
    if (!ok) { failed(key); return res.status(401).json({ error: "wrong username or password" }); }
    fails.delete(key); setSession(req, res, name);
    res.json({ ok: true, user: name });
  });

  app.post("/auth/logout", (req, res) => {
    if (!csrf(req, res)) return;
    delete sessions[sha(cookie(req, "sid") || "")]; saveS();
    res.append("Set-Cookie", "sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
    res.json({ ok: true });
  });

  app.get("/auth/me", requireUser, (req, res) => {
    const u = U().users[req.user]; const s = als.getStore();
    res.json({ user: req.user, admin: !!u?.admin, google: s.googleStatus() });
  });

  // personal token for the userscript (shown once)
  app.post("/api/token", requireUser, (req, res) => {
    if (req.bearer) return res.status(403).json({ error: "log in with the browser to create tokens" });
    const d = U(), mine = Object.entries(d.tokens).filter(([, u]) => u === req.user);
    if (mine.length >= 5) delete d.tokens[mine[0][0]];
    const t = "ytw_" + crypto.randomBytes(24).toString("hex");
    d.tokens[sha(t)] = req.user; saveU(d); res.json({ token: t });
  });

  app.post("/api/admin/invite", requireUser, (req, res) => {
    const d = U(); if (!d.users[req.user]?.admin) return res.status(403).json({ error: "admin only" });
    const code = crypto.randomBytes(9).toString("base64url");
    d.invites[sha(code)] = { by: req.user, exp: Date.now() + 7 * DAY }; saveU(d);
    res.json({ invite: code, expiresInDays: 7 });
  });

  // signed state for the Google link flow
  const sign = (user, nonce, ts) => crypto.createHmac("sha256", U().secret).update(`${user}.${nonce}.${ts}`).digest("hex");
  const makeState = (user) => { const n = crypto.randomBytes(8).toString("hex"), t = Date.now(); return `${n}.${t}.${sign(user, n, t)}`; };
  const checkState = (user, st = "") => {
    const [n, t, h] = String(st).split("."); if (!n || !t || !h || Date.now() - Number(t) > 10 * 60e3) return false;
    const want = Buffer.from(sign(user, n, t)), got = Buffer.from(h);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  };
  return { requireUser, makeState, checkState };
}
