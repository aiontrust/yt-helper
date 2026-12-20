// Generic multi-source feed adapters. Every adapter returns items of one shape:
// { id, title, link, author, published, summary, thumb, embed:{kind,id,path?} | undefined }
import fs from "node:fs";
import dns from "node:dns/promises";
import net from "node:net";
import crypto from "node:crypto";
import { userFile } from "./ctx.js";

const load = () => { try { return JSON.parse(fs.readFileSync(userFile("sources.json"), "utf8")); } catch { return { sources: [], layout: [], windows: {} }; } };
const save = (d) => fs.writeFileSync(userFile("sources.json"), JSON.stringify(d, null, 2), { mode: 0o600 });

// ---------- safe fetching (the server fetches URLs a client names, so block internal targets) ----------
export const isPrivate = (ip) => {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || a >= 224 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const l = ip.toLowerCase();
  if (l.startsWith("::ffff:")) return isPrivate(l.slice(7));
  return l === "::1" || l === "::" || l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe80");
};

async function readCapped(r, cap) {
  const reader = r.body.getReader(); const chunks = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    n += value.length; if (n > cap) { reader.cancel(); throw new Error("response too large"); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function safeFetch(url, accept = "*/*", hops = 3) {
  let u = new URL(url);
  for (let i = 0; i <= hops; i++) {
    if (!/^https?:$/.test(u.protocol)) throw new Error("only http(s) URLs are allowed");
    const addrs = net.isIP(u.hostname) ? [{ address: u.hostname }] : await dns.lookup(u.hostname, { all: true });
    if (!addrs.length || addrs.some((a) => isPrivate(a.address))) throw new Error("blocked address");
    const r = await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(8000), headers: { "user-agent": "yt-helper/0.4 feed-reader", accept } });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) { u = new URL(r.headers.get("location"), u); continue; }
    if (!r.ok) throw new Error("upstream " + r.status);
    return readCapped(r, 2_000_000);
  }
  throw new Error("too many redirects");
}

// ---------- RSS / Atom ----------
const ent = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
const dec = (s = "") => ent(s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"));
const strip = (s = "") => ent(dec(s).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
const tag = (b, n) => (b.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, "i")) || [])[1] || "";
const attr = (b, n, a) => dec((b.match(new RegExp(`<${n}\\s[^>]*?${a}="([^"]*)"`, "i")) || [])[1] || "");
const https = (u) => (/^https:\/\//i.test(u || "") ? u : "");

export function embedFromLink(link = "", ytId = "") {
  if (ytId) return { kind: "youtube", id: ytId };
  let m = link.match(/(?:youtube\.com\/watch\?(?:[^#]*&)?v=|youtu\.be\/|youtube\.com\/shorts\/)([\w-]{11})/);
  if (m) return { kind: "youtube", id: m[1] };
  m = link.match(/vimeo\.com\/(?:[\w\/]*\/)?(\d{5,})/);
  if (m) return { kind: "vimeo", id: m[1] };
  return undefined;
}

export function parseFeed(xml) {
  const out = [];
  for (const m of xml.matchAll(/<(entry|item)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)) {
    const b = m[2];
    const link = attr(b, "link", "href") || strip(tag(b, "link"));
    const raw = tag(b, "content") || tag(b, "summary") || tag(b, "description") || tag(b, "media:description");
    const img = (dec(raw).match(/<img[^>]+src="([^"]+)"/i) || [])[1];
    const when = Date.parse(strip(tag(b, "published") || tag(b, "updated") || tag(b, "pubDate") || tag(b, "dc:date")));
    out.push({
      id: strip(tag(b, "id")) || link || strip(tag(b, "title")),
      title: strip(tag(b, "title")) || "(untitled)",
      link: /^https?:\/\//i.test(link) ? link : "",
      author: strip(tag(tag(b, "author"), "name")) || strip(tag(b, "author")) || strip(tag(b, "dc:creator")),
      published: Number.isNaN(when) ? "" : new Date(when).toISOString(),
      summary: strip(raw).slice(0, 500),
      thumb: https(attr(b, "media:thumbnail", "url") || img),
      embed: embedFromLink(link, strip(tag(b, "yt:videoId"))),
    });
  }
  return out;
}

// ---------- adapters ----------
const NAME = /^[\w-]{1,60}$/;
const bad = (m) => Object.assign(new Error(m), { bad: true });

export const ADAPTERS = {
  async youtube(ref, ctx) {
    let url;
    if (/^UC[\w-]{22}$/.test(ref)) url = `https://www.youtube.com/feeds/videos.xml?channel_id=${ref}`;
    else if (/^(PL|UU|OL|FL)[\w-]{10,}$/.test(ref)) url = `https://www.youtube.com/feeds/videos.xml?playlist_id=${ref}`;
    else if (/^@?[\w.-]{3,40}$/.test(ref)) {
      const id = await ctx.channelId("@" + ref.replace(/^@/, ""));
      if (!id) throw bad("channel not found");
      url = `https://www.youtube.com/feeds/videos.xml?channel_id=${id}`;
    } else throw bad("use a channel ID (UC…), @handle or public playlist ID");
    return parseFeed(await safeFetch(url, "application/atom+xml"));
  },
  async vimeo(ref) {
    if (!/^(?:(?:channels|groups)\/)?[\w-]{1,60}$/.test(ref)) throw bad("use a username, channels/NAME or groups/NAME");
    const path = /^(channels|groups)\//.test(ref) ? ref : ref;
    return parseFeed(await safeFetch(`https://vimeo.com/${path}/videos/rss`, "application/rss+xml"));
  },
  async reddit(ref) {
    const m = ref.match(/^(?:(r|u)\/)?([\w-]{1,40})$/); if (!m) throw bad("use r/subreddit or u/user");
    const path = m[1] === "u" ? `user/${m[2]}` : `r/${m[2]}`;
    return parseFeed(await safeFetch(`https://www.reddit.com/${path}/.rss`, "application/atom+xml"));
  },
  async mastodon(ref) {
    const m = ref.match(/^@?([\w.]+)@([\w.-]+\.[a-z]{2,})$/i); if (!m) throw bad("use @user@instance.tld");
    return parseFeed(await safeFetch(`https://${m[2]}/@${m[1]}.rss`, "application/rss+xml"));
  },
  async bluesky(ref) {
    if (!/^[\w.-]+\.[a-z]{2,}$/i.test(ref)) throw bad("use a handle like name.bsky.social");
    const j = JSON.parse(await safeFetch(`https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(ref)}&limit=30`, "application/json"));
    return (j.feed || []).map(({ post: p }) => ({
      id: p.uri, title: String(p.record?.text || "").slice(0, 140) || "(post)",
      link: `https://bsky.app/profile/${p.author.handle}/post/${p.uri.split("/").pop()}`,
      author: p.author.displayName || p.author.handle, published: p.record?.createdAt || "",
      summary: String(p.record?.text || "").slice(0, 500), thumb: https(p.embed?.images?.[0]?.thumb || p.embed?.thumbnail), embed: undefined,
    }));
  },
  async hn(ref) {
    const map = { front: "frontpage", newest: "newest", best: "best", ask: "ask", show: "show" };
    if (!map[ref]) throw bad("use front, newest, best, ask or show");
    return parseFeed(await safeFetch(`https://hnrss.org/${map[ref]}`, "application/rss+xml"));
  },
  async rss(ref) {
    if (!/^https?:\/\//i.test(ref)) throw bad("use a full http(s) feed URL");
    return parseFeed(await safeFetch(ref, "application/rss+xml, application/atom+xml, text/xml"));
  },
  // Sites with no public feed (X, Instagram, TikTok, Twitch): paste post URLs / twitch:name, shown via official embeds.
  async embeds(ref) {
    const items = [];
    for (const t of ref.split(/[\s,]+/).filter(Boolean)) {
      let m;
      if ((m = t.match(/^twitch:(\w{3,25})$/i)))
        items.push({ id: t, title: `Twitch: ${m[1]} (live)`, link: `https://www.twitch.tv/${m[1]}`, author: m[1], embed: { kind: "twitch", id: m[1] } });
      else if ((m = t.match(/^https:\/\/(?:www\.)?(?:x|twitter)\.com\/(\w+)\/status\/(\d+)/i)))
        items.push({ id: t, title: `Post by @${m[1]}`, link: t, author: m[1], embed: { kind: "x", id: m[2] } });
      else if ((m = t.match(/^https:\/\/(?:www\.)?instagram\.com\/(p|reel)\/([\w-]+)/i)))
        items.push({ id: t, title: `Instagram ${m[1]}`, link: t, embed: { kind: "instagram", id: m[2], path: m[1] } });
      else if ((m = t.match(/^https:\/\/(?:www\.)?tiktok\.com\/@[\w.]+\/video\/(\d+)/i)))
        items.push({ id: t, title: "TikTok video", link: t, embed: { kind: "tiktok", id: m[1] } });
      else throw bad(`unrecognized: ${t.slice(0, 60)}`);
    }
    return items;
  },
};

// ---------- routes ----------
export function mountSources(app, channelId) {
  app.get("/api/sources", (_q, res) => res.json(load()));

  app.post("/api/sources", (req, res) => {
    const { type, ref, name } = req.body || {};
    if (!ADAPTERS[type]) return res.status(400).json({ error: "unknown type" });
    const r = String(ref || "").trim();
    if (!r || r.length > 1500) return res.status(400).json({ error: "bad ref" });
    const d = load();
    if (d.sources.length >= 100) return res.status(400).json({ error: "too many sources" });
    const s = { id: crypto.randomBytes(5).toString("hex"), type, ref: r, name: String(name || r).trim().slice(0, 60) };
    d.sources.push(s); save(d); res.json(s);
  });

  app.delete("/api/sources/:id", (req, res) => {
    const d = load();
    d.sources = d.sources.filter((s) => s.id !== req.params.id);
    d.layout = d.layout.filter((i) => i !== req.params.id); if (d.windows) delete d.windows[req.params.id]; save(d); res.json({ ok: true });
  });

  app.put("/api/layout", (req, res) => {
    const d = load(); const ids = new Set(d.sources.map((s) => s.id));
    d.layout = (Array.isArray(req.body?.ids) ? req.body.ids : []).filter((i) => ids.has(i)).slice(0, 24);
    const num = (v) => (Number.isFinite(+v) ? Math.max(-10000, Math.min(10000, Math.round(+v))) : 0);
    d.windows = {};
    for (const id of d.layout) {
      const g = req.body?.windows?.[id];
      if (g) d.windows[id] = { x: num(g.x), y: num(g.y), w: num(g.w), h: num(g.h), min: !!g.min, max: !!g.max };
    }
    save(d); res.json({ ok: true });
  });

  app.get("/api/sources/:id/items", async (req, res) => {
    const s = load().sources.find((x) => x.id === req.params.id);
    if (!s) return res.status(404).json({ error: "no such source" });
    try {
      const items = (await ADAPTERS[s.type](s.ref, { channelId })) || [];
      items.sort((a, b) => (b.published || "").localeCompare(a.published || ""));
      res.json(items.slice(0, 40));
    } catch (e) { res.status(e.bad ? 400 : e.response?.status === 409 ? 409 : 502).json({ error: e.message }); }
  });
}
