// Isolated "lanes": each profile has its own sources, feed, seen-list and (optional) save playlist.
// Feeds come from public channel RSS + Data API search, never from any watch history.
import fs from "node:fs";
import { userFile } from "./ctx.js";

const PREFIX = process.env.PROFILE_PLAYLIST_PREFIX || "Helper:";
const load = () => { try { return JSON.parse(fs.readFileSync(userFile("profiles.json"), "utf8")); } catch { return {}; } };
const write = (d) => fs.writeFileSync(userFile("profiles.json"), JSON.stringify(d, null, 2), { mode: 0o600 });

export function parseRss(xml) {
  const out = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1], g = (re) => (e.match(re) || [])[1];
    const id = g(/<yt:videoId>([\w-]{11})<\/yt:videoId>/);
    if (!id) continue;
    out.push({
      id,
      title: (g(/<title>([\s\S]*?)<\/title>/) || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">"),
      channel: g(/<author>\s*<name>([\s\S]*?)<\/name>/) || "",
      published: g(/<published>([^<]+)<\/published>/) || "",
    });
  }
  return out;
}

const searchCache = new Map(); // q -> {t, items}; search costs 100 quota units, so cache 6h
const SIX_H = 6 * 3600e3;
const NAME_RE = /^[\w .-]{1,40}$/;

export function mountProfiles(app, yt, wrap) {
  const getP = (req, res) => {
    const p = load()[req.params.name];
    if (!p) { res.status(404).json({ error: "no such profile" }); return null; }
    return p;
  };

  app.get("/api/profiles", (_q, res) => res.json(Object.entries(load()).map(([name, p]) => ({ name, ...p, seen: undefined }))));

  app.put("/api/profiles/:name", (req, res) => {
    const name = req.params.name;
    if (!NAME_RE.test(name)) return res.status(400).json({ error: "bad name" });
    const all = load(), old = all[name] || {};
    const list = (v, f) => (Array.isArray(v) ? v.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 50).map(f || ((x) => x)) : []);
    all[name] = {
      channels: list(req.body.channels),            // channel IDs (UC...) or @handles
      queries: list(req.body.queries),              // search topics
      canAct: !!req.body.canAct,                    // may this lane like/save via your account?
      playlistId: old.playlistId, seen: old.seen || [],
    };
    write(all);
    res.json({ ok: true });
  });

  app.delete("/api/profiles/:name", (req, res) => { const a = load(); delete a[req.params.name]; write(a); res.json({ ok: true }); });

  async function channelId(ref) {
    if (/^UC[\w-]{22}$/.test(ref)) return ref;
    const r = await yt.channels.list({ part: ["id"], forHandle: ref.replace(/^@?/, "@") });
    return r.data.items?.[0]?.id;
  }

  // ---- your own playlists (private ones included, via the authorized account) ----
  app.get("/api/playlists", async (_req, res) => {
    try {
      const out = []; let pageToken;
      do {
        const r = await yt.playlists.list({ part: ["snippet", "contentDetails"], mine: true, maxResults: 50, pageToken });
        out.push(...(r.data.items || []).map((x) => ({ id: x.id, title: x.snippet.title, count: x.contentDetails.itemCount })));
        pageToken = r.data.nextPageToken;
      } while (pageToken && out.length < 300);
      res.json(out);
    } catch (e) { res.status(e?.response?.status || 500).json({ error: e?.errors?.[0]?.message || e.message }); }
  });

  app.get("/api/playlists/:id/items", async (req, res) => {
    if (!/^[\w-]{10,60}$/.test(req.params.id)) return res.status(400).json({ error: "bad playlist id" });
    try {
      const out = []; let pageToken;
      do {
        const r = await yt.playlistItems.list({ part: ["snippet"], playlistId: req.params.id, maxResults: 50, pageToken });
        for (const i of r.data.items || []) {
          const s = i.snippet, id = s.resourceId?.videoId;
          if (!id || s.title === "Private video" || s.title === "Deleted video") continue;
          out.push({ id, title: s.title, channel: s.videoOwnerChannelTitle || "", published: s.publishedAt || "" });
        }
        pageToken = r.data.nextPageToken;
      } while (pageToken && out.length < 200);
      res.json(out);
    } catch (e) { res.status(e?.response?.status || 500).json({ error: e?.errors?.[0]?.message || e.message }); }
  });

  // single-channel feed (newest first); used by the multi-channel wall
  app.get("/api/channels/feed", async (req, res) => {
    try {
      const id = await channelId(String(req.query.ref || ""));
      if (!id) return res.status(404).json({ error: "channel not found" });
      const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${id}`);
      if (!r.ok) return res.status(502).json({ error: "feed unavailable" });
      res.json(parseRss(await r.text()).sort((a, b) => b.published.localeCompare(a.published)));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.get("/api/profiles/:name/feed", async (req, res) => {
    const p = getP(req, res); if (!p) return;
    try {
      const seen = new Set(p.seen);
      const items = [];
      await Promise.all(p.channels.map(async (c) => {
        try {
          const id = await channelId(c); if (!id) return;
          const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${id}`);
          if (r.ok) items.push(...parseRss(await r.text()));
        } catch {}
      }));
      await Promise.all(p.queries.map(async (q) => {
        try {
          let hit = searchCache.get(q);
          if (!hit || Date.now() - hit.t > SIX_H) {
            const r = await yt.search.list({ part: ["snippet"], q, type: ["video"], maxResults: 10, safeSearch: "none" });
            hit = { t: Date.now(), items: (r.data.items || []).map((i) => ({ id: i.id.videoId, title: i.snippet.title, channel: i.snippet.channelTitle, published: i.snippet.publishedAt })) };
            searchCache.set(q, hit);
          }
          items.push(...hit.items);
        } catch {}
      }));
      const uniq = [...new Map(items.map((i) => [i.id, i])).values()]
        .filter((i) => !seen.has(i.id))
        .sort((a, b) => (b.published || "").localeCompare(a.published || ""))
        .slice(0, 40);
      res.json(uniq);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // mark watched (hides it from this lane only)
  app.post("/api/profiles/:name/seen", (req, res) => {
    const all = load(), p = all[req.params.name];
    if (!p) return res.status(404).json({ error: "no such profile" });
    const id = String(req.body.video || "");
    if (/^[\w-]{11}$/.test(id) && !p.seen.includes(id)) { p.seen.push(id); p.seen = p.seen.slice(-2000); write(all); }
    res.json({ ok: true });
  });

  async function lanePlaylist(name) {
    const all = load(), p = all[name];
    if (p.playlistId) return p.playlistId;
    const title = `${PREFIX} ${name}`;
    let token, found;
    do {
      const r = await yt.playlists.list({ part: ["snippet"], mine: true, maxResults: 50, pageToken: token });
      found = r.data.items?.find((x) => x.snippet.title === title);
      token = r.data.nextPageToken;
    } while (!found && token);
    const id = found?.id || (await yt.playlists.insert({
      part: ["snippet", "status"],
      requestBody: { snippet: { title }, status: { privacyStatus: "private" } },
    })).data.id;
    p.playlistId = id; write(all);
    return id;
  }

  app.post("/api/profiles/:name/like", wrap(async (id, req) => {
    const p = load()[req.params.name];
    if (!p) throw Object.assign(new Error("no such profile"), { response: { status: 404 } });
    if (!p.canAct) throw Object.assign(new Error("this profile is read-only (canAct is off)"), { response: { status: 403 } });
    await yt.videos.rate({ id, rating: "like" });
    return { liked: true };
  }));
  app.post("/api/profiles/:name/save", wrap(async (id, req) => {
    const p = load()[req.params.name];
    if (!p) throw Object.assign(new Error("no such profile"), { response: { status: 404 } });
    if (!p.canAct) throw Object.assign(new Error("this profile is read-only (canAct is off)"), { response: { status: 403 } });
    const playlistId = await lanePlaylist(req.params.name);
    const dup = await yt.playlistItems.list({ part: ["id"], playlistId, videoId: id, maxResults: 1 });
    if (!dup.data.items?.length)
      await yt.playlistItems.insert({ part: ["snippet"], requestBody: { snippet: { playlistId, resourceId: { kind: "youtube#video", videoId: id } } } });
    return { saved: true, playlist: `${PREFIX} ${req.params.name}` };
  }));
}
