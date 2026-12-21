"use strict";
{
const $ = s => document.querySelector(s);
const S = window.NervSession;
const q = new URLSearchParams(location.search);

// Only follow a return path on this site, never off it.
const next = (q.get("next") || "").match(/^\/(?!\/)[\w\-./]*$/) ? q.get("next") : "";

const msg = (text, err) => { const m = $("#loginMsg"); m.textContent = text || ""; m.classList.toggle("err", !!err); };

function signedIn(on) {
  $("#login").hidden = on;
  $("#tools").hidden = !on;
  $("#out").hidden = !on;
  if (!on) $("#lPass").focus();
}

$("#loginForm").addEventListener("submit", async e => {
  e.preventDefault();
  const pass = $("#lPass").value;
  msg("Checking\u2026");
  try {
    const res = await fetch("/api/auth", { headers: { "x-passcode": pass } });
    if (res.status === 401) { msg("That passcode isn't right.", true); return; }
    if (!res.ok) { const d = await res.json().catch(() => ({})); msg(d.error || `Error ${res.status}`, true); return; }
  } catch { msg("Can't reach the server - check your connection.", true); return; }
  S.set(pass);
  if (next) { location.replace(next); return; }
  msg(""); $("#lPass").value = ""; signedIn(true);
});

$("#out").onclick = () => { S.clear(); history.replaceState(null, "", "/"); msg(""); signedIn(false); };

if (S.pass()) {
  if (next) location.replace(next); else signedIn(true);
} else {
  if (q.get("why") === "changed") msg("The passcode has changed - sign in again.", true);
  signedIn(false);
}
}
