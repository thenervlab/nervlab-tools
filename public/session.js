// One sign-in for the whole site. The hub asks for the passcode once and
// every tool underneath reads it from here. The passcode is still checked
// server-side by each function; this only remembers what was typed.
"use strict";
window.NervSession = (() => {
  const K = "nervlab-tools-v1";
  const OLD = "nervlab-eln-v1";          // where the ELN kept it before the hub sign-in
  const read = k => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch { return {}; } };
  const s = read(K);
  const save = () => { try { localStorage.setItem(K, JSON.stringify(s)); } catch {} };

  // Carry an existing ELN sign-in across so nobody is signed out by the move.
  if (!s.pass) {
    const o = read(OLD);
    if (o.pass) {
      s.pass = o.pass; save();
      delete o.pass; try { localStorage.setItem(OLD, JSON.stringify(o)); } catch {}
    }
  }

  return {
    pass: () => s.pass || "",
    set: p => { s.pass = p; save(); },
    clear: () => { delete s.pass; save(); },
    // Send someone to the hub to sign in, then bring them back here.
    toHub: why => {
      const q = new URLSearchParams({ next: location.pathname });
      if (why) q.set("why", why);
      location.replace("/?" + q);
    },
  };
})();
