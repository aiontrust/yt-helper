# YT Helper
Watch YouTube signed out; likes and saves are sent through your own backend, which holds a one-time OAuth grant for your account (official YouTube Data API).

## Setup
1. `cp .env.example .env` and set `SETUP_CODE` (12+ random characters).
2. `npm install && node --env-file=.env server.js`
3. Open `/login.html`, choose "Have an invite? Create an account", and use the SETUP_CODE as the invite. The first account is the admin.
4. On the wall page the admin presses **Invite** to mint a one-time code (7 days) for each friend. Everyone gets their own sources, layout, lanes and data.
5. Optional, for YouTube likes/saves/playlists: create a Google Cloud project, enable "YouTube Data API v3", add an OAuth client (Web) with redirect URI
   `http://localhost:3000/auth/google/callback` (or your deployed URL), put the id/secret in `.env`. Each user then presses **Link YouTube** once to authorize *their own* account.
6. Userscript: press **Userscript token** on the wall page, install `yt-helper.user.js` in Tampermonkey, paste the server URL and the token.

## Notes
- Saves go to a private playlist "Saved (Helper)" (the API can't write to Watch Later).
- Quota: like/save cost ~50 units each, default 10,000/day.
- Deploy behind HTTPS (set TRUST_PROXY=1 behind a reverse proxy so cookies are Secure). Passwords are scrypt-hashed; sessions are httpOnly SameSite=Strict cookies; failed logins lock out for 60s after 5 tries.
- `data/` holds each user's files and Google refresh token: keep it private and back it up.

## Feed Wall (any source) — open /wall.html
Sources: YouTube, Vimeo, Reddit, Mastodon, Bluesky, Hacker News, any RSS/Atom URL, plus X / Instagram / TikTok / Twitch via official embeds
(paste post URLs or `twitch:name`; those sites have no public feed, and this project does not scrape past logins).
Each source becomes a pane; the layout is saved on the server. The server only fetches public URLs (private/internal addresses are blocked).
Reddit sometimes refuses requests from datacenter IPs; if a Reddit pane errors, run the server from a home connection.
