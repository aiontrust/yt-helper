import express from "express";
import { google } from "googleapis";
import fs from "node:fs";
import path from "node:path";
import { store, userFile } from "./ctx.js";
import { mountAuth } from "./auth.js";
import { mountProfiles } from "./profiles.js";
import { mountSources } from "./sources.js";

const {
  SETUP_CODE, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
  REDIRECT_URI = "http://localhost:3000/auth/google/callback",
  PORT = 3000, DATA_DIR = "./data", SAVE_PLAYLIST_TITLE = "Saved (Helper)",
} = process.env;

if (!SETUP_CODE || SETUP_CODE.length < 12) {
  console.error("Set SETUP_CODE (12+ random chars). It is the invite code for the very first (admin) account.");
  process.exit(1);
}
const googleConfigured = !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);

// ---- one Google client per user, tokens stored in that user's directory ----
const clients = new Map();
function googleFor(dir) {
  let c = clients.get(dir); if (c) return c;
  const oauth = new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, REDIRECT_URI);
  const f = path.join(dir, "tokens.json");
  try { oauth.setCredentials(JSON.parse(fs.readFileSync(f, "utf8"))); } catch {}
  oauth.on("tokens", (t) => {
    let cur = {}; try { cur = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
    fs.writeFileSync(f, JSON.stringify({ ...cur, ...t }), { mode: 0o600 });
  });
  c = { oauth, yt: google.youtube({ version: "v3", auth: oauth }) };
  clients.set(dir, c); return c;
}
const isLinked = (c) => !!(c.oauth.credentials.refresh_token || c.oauth.credentials.access_token);

const makeStore = (user, dir) => ({
  user, dir,
  googleStatus: () => ({ configured: googleConfigured, linked: googleConfigured && isLinked(googleFor(dir)) }),
  yt: () => {
    if (!googleConfigured) throw Object.assign(new Error("Google is not configured on this server"), { response: { status: 409 } });
    const c = googleFor(dir);
    if (!isLinked(c)) throw Object.assign(new Error("link your YouTube account first (Link YouTube button)"), { response: { status: 409 } });
    return c.yt;
  },
});

// modules use `yt.videos.rate(...)` etc.; this resolves to the *current user's* client
export const yt = new Proxy({}, { get: (_, k) => store().yt()[k] });

const meta = () => { try { return JSON.parse(fs.readFileSync(userFile("meta.json"), "utf8")); } catch { return {}; } };
const setMeta = (p) => fs.writeFileSync(userFile("meta.json"), JSON.stringify({ ...meta(), ...p }), { mode: 0o600 });

const ID_RE = /^[\w-]{11}$/;
const videoIdFrom = (v = "") => {
  if (ID_RE.test(v)) return v;
  try {
    const u = new URL(v);
    const id = u.hostname === "youtu.be" ? u.pathname.slice(1) : u.searchParams.get("v") || u.pathname.split("/").pop();
    return ID_RE.test(id) ? id : null;
  } catch { return null; }
};

async function savePlaylistId() {
  if (meta().playlistId) return meta().playlistId;
  let pageToken;
  do {
    const r = await yt.playlists.list({ part: ["snippet"], mine: true, maxResults: 50, pageToken });
    const hit = r.data.items?.find((p) => p.snippet.title === SAVE_PLAYLIST_TITLE);
    if (hit) { setMeta({ playlistId: hit.id }); return hit.id; }
    pageToken = r.data.nextPageToken;
  } while (pageToken);
  const c = await yt.playlists.insert({
    part: ["snippet", "status"],
    requestBody: { snippet: { title: SAVE_PLAYLIST_TITLE }, status: { privacyStatus: "private" } },
  });
  setMeta({ playlistId: c.data.id });
  return c.data.id;
}
const findItem = async (playlistId, videoId) =>
  (await yt.playlistItems.list({ part: ["id"], playlistId, videoId, maxResults: 1 })).data.items?.[0]?.id;

const app = express();
if (process.env.TRUST_PROXY) app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use((_q, res, next) => { res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin" }); next(); });
app.use(express.json({ limit: "100kb" }));
app.use(express.static("public"));

const { requireUser, makeState, checkState } = mountAuth(app, { setupCode: SETUP_CODE, dataDir: DATA_DIR, makeStore });

// ---- link YOUR Google/YouTube account (per user) ----
app.get("/auth/google/start", requireUser, (req, res) => {
  if (!googleConfigured) return res.status(409).send("Google is not configured on this server.");
  res.redirect(googleFor(store().dir).oauth.generateAuthUrl({
    access_type: "offline", prompt: "consent", state: makeState(req.user),
    scope: ["https://www.googleapis.com/auth/youtube"],
  }));
});
app.get("/auth/google/callback", requireUser, async (req, res) => {
  if (!checkState(req.user, String(req.query.state))) return res.status(400).send("Bad or expired state. Start again from the app.");
  try {
    const c = googleFor(store().dir);
    const { tokens } = await c.oauth.getToken(String(req.query.code));
    c.oauth.setCredentials(tokens);
    let cur = {}; try { cur = JSON.parse(fs.readFileSync(userFile("tokens.json"), "utf8")); } catch {}
    fs.writeFileSync(userFile("tokens.json"), JSON.stringify({ ...cur, ...tokens }), { mode: 0o600 });
    res.redirect("/wall.html");
  } catch (e) { res.status(400).send("Google authorization failed: " + e.message); }
});

// ---- API: everything below needs a logged-in user ----
app.use("/api", requireUser);

const wrap = (fn) => async (req, res) => {
  try {
    const videoId = videoIdFrom(req.body?.video || req.query?.video);
    if (!videoId) return res.status(400).json({ error: "invalid video id/url" });
    res.json({ ok: true, videoId, ...(await fn(videoId, req)) });
  } catch (e) {
    res.status(e?.response?.status || 500).json({ error: e?.errors?.[0]?.message || e.message });
  }
};

app.post("/api/like",   wrap(async (id) => (await yt.videos.rate({ id, rating: "like" }), { liked: true })));
app.post("/api/unlike", wrap(async (id) => (await yt.videos.rate({ id, rating: "none" }), { liked: false })));
app.post("/api/save", wrap(async (id) => {
  const playlistId = await savePlaylistId();
  if (await findItem(playlistId, id)) return { saved: true, already: true };
  await yt.playlistItems.insert({ part: ["snippet"], requestBody: { snippet: { playlistId, resourceId: { kind: "youtube#video", videoId: id } } } });
  return { saved: true };
}));
app.post("/api/unsave", wrap(async (id) => {
  const itemId = await findItem(await savePlaylistId(), id);
  if (itemId) await yt.playlistItems.delete({ id: itemId });
  return { saved: false };
}));

mountProfiles(app, yt, wrap);
mountSources(app, async (ref) => (await yt.channels.list({ part: ["id"], forHandle: ref })).data.items?.[0]?.id);

app.get("/api/health", (_q, res) => res.json({ ok: true }));
app.listen(PORT, () => console.log(`yt-helper on :${PORT}`));
