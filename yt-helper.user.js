// ==UserScript==
// @name         YT Helper: like/save while signed out
// @match        https://www.youtube.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      *
// ==/UserScript==
(() => {
  const call = (action, video) => {
    let server = GM_getValue("server") || prompt("Helper server URL (e.g. https://yt.example.com)");
    let key = GM_getValue("key") || prompt("Personal token (create it on the wall page: Userscript token)");
    if (!server || !key) return;
    GM_setValue("server", server); GM_setValue("key", key);
    GM_xmlhttpRequest({
      method: "POST", url: server.replace(/\/$/, "") + "/api/" + action,
      headers: { "content-type": "application/json", "authorization": "Bearer " + key },
      data: JSON.stringify({ video }),
      onload: (r) => toast(r.status === 200 ? `${action} ✓` : `${action} failed: ${r.responseText}`),
      onerror: () => toast("helper unreachable"),
    });
  };
  const toast = (t) => { const d = document.createElement("div");
    d.textContent = t; d.style.cssText = "position:fixed;bottom:70px;right:16px;background:#222;color:#fff;padding:8px 12px;border-radius:8px;z-index:99999";
    document.body.append(d); setTimeout(() => d.remove(), 2500); };
  const bar = document.createElement("div");
  bar.style.cssText = "position:fixed;bottom:16px;right:16px;z-index:99999;display:flex;gap:6px";
  for (const [label, action] of [["👍","like"],["Save","save"]]) {
    const b = document.createElement("button"); b.textContent = label;
    b.style.cssText = "padding:8px 12px;border-radius:8px;border:0;cursor:pointer";
    b.onclick = () => { const v = new URL(location.href).searchParams.get("v") || location.pathname.split("/").pop(); call(action, v); };
    bar.append(b);
  }
  document.body.append(bar);
})();
