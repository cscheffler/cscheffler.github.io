/*
 * live-sync.js: one presenter drives a page, and every viewer's copy follows live.
 *
 * Backend: Firebase Realtime Database. Each page (artifact) gets its own namespace:
 *     /artifacts/<artifactId>/state    JSON string of the page state
 *     /artifacts/<artifactId>/live     true while the presenter is connected
 *     /artifacts/<artifactId>/updated  server timestamp of the last change
 * Anyone can read. Only the Google account whose UID is in the database rules can write.
 *
 * Use it in a page:
 *     <script src="live-sync.js"></script>
 *     ...after the page has loaded its data and built its UI:
 *     LiveSync.init({
 *       artifactId: "my-artifact",            // lowercase letters, digits, hyphens
 *       firebaseConfig: { ... },              // from the Firebase console
 *       getState: () => ({ ... }),            // plain JSON-serialisable object
 *       applyState: state => { ... },        // set the page to that state and redraw
 *     });
 *
 * Presenter: open the page with ?present in the URL (e.g. .../index.html?present) and sign in.
 * Viewers: open the plain URL. They follow the presenter; touching any control lets them
 * explore on their own, and "Follow presenter" puts them back in sync.
 *
 * getState is polled every 200 ms and compared as a JSON string, so the page needs no hooks:
 * any change to the state it returns is broadcast.
 */
(function () {
  "use strict";
  const SDK = "https://www.gstatic.com/firebasejs/10.12.2/";
  const POLL_MS = 200, PUSH_DELAY_MS = 120;

  const CSS = `
  .ls-bar{position:fixed;left:12px;bottom:max(12px,env(safe-area-inset-bottom));z-index:9999;display:flex;align-items:center;gap:10px;flex-wrap:wrap;
    max-width:calc(100vw - 24px);padding:6px 6px 6px 14px;border-radius:22px;background:var(--ink,#1a1817);color:var(--card,#fff);
    font:14px/1.3 system-ui,-apple-system,"Segoe UI",sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.25)}
  .ls-bar[hidden]{display:none}
  .ls-dot{flex:none;width:9px;height:9px;border-radius:50%;background:#9a9a9a}
  .ls-dot.on{background:#2fbf71;box-shadow:0 0 0 3px rgba(47,191,113,.3)}
  .ls-dot.bad{background:#e5484d}
  .ls-msg{padding:6px 0}
  .ls-bar button{font:inherit;font-weight:600;border:0;border-radius:18px;padding:8px 14px;min-height:36px;background:var(--card,#fff);color:var(--ink,#1a1817);cursor:pointer}
  .ls-bar button:focus-visible{outline:2px solid #2fbf71;outline-offset:2px}
  .ls-uid{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;opacity:.85;overflow-wrap:anywhere}`;

  function h(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  function makeBar() {
    const st = h("style"); st.textContent = CSS; document.head.appendChild(st);
    const bar = h("div", "ls-bar"); bar.setAttribute("role", "status"); bar.hidden = true;
    document.body.appendChild(bar);
    // parts: [dot, message, ...buttons]
    return (dotState, message, buttons = []) => {
      bar.replaceChildren();
      const dot = h("span", "ls-dot" + (dotState ? " " + dotState : ""));
      bar.append(dot, h("span", "ls-msg", message));
      for (const b of buttons) {
        if (b.html) { bar.append(b.html); continue; }
        const btn = h("button", "", b.label); btn.type = "button"; btn.onclick = b.onClick; bar.append(btn);
      }
      bar.hidden = false;
      // Pages can keep content clear of the bar with: padding-bottom: var(--ls-h, 0px)
      document.documentElement.style.setProperty("--ls-h", (bar.offsetHeight + 20) + "px");
    };
  }

  async function init(o) {
    const id = String(o.artifactId || "");
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) { console.error("LiveSync: artifactId must be lowercase letters, digits and hyphens"); return; }
    if (typeof o.getState !== "function" || typeof o.applyState !== "function") { console.error("LiveSync: getState and applyState are required"); return; }
    const presenter = new URLSearchParams(location.search).has("present");
    const cfg = o.firebaseConfig || {};
    const show = makeBar();

    if (!cfg.apiKey || !cfg.databaseURL || /PASTE/i.test(cfg.apiKey + cfg.databaseURL)) {
      if (presenter) show("bad", "Live sync is not set up: add your Firebase config to this page.");
      return;
    }
    show("", "Connecting…");

    let fb;
    try {
      const [a, u, d] = await Promise.all([import(SDK + "firebase-app.js"), import(SDK + "firebase-auth.js"), import(SDK + "firebase-database.js")]);
      fb = Object.assign({}, a, u, d);
    } catch (e) {
      console.error("LiveSync: could not load Firebase", e);
      show("bad", "Live sync could not load.");
      return;
    }

    const app = fb.initializeApp(cfg, "live-sync-" + id);
    const db = fb.getDatabase(app);
    const base = "artifacts/" + id;
    const ser = () => { try { return JSON.stringify(o.getState()); } catch (e) { return null; } };
    let connected = false;
    let render = () => {};
    fb.onValue(fb.ref(db, ".info/connected"), s => { connected = s.val() === true; render(); });

    if (presenter) {
      const auth = fb.getAuth(app);
      let user = null, allowed = null, last = null, timer = null;

      const push = async () => {
        const s = ser(); if (!s || !user || !allowed || s === last) return;
        const prev = last; last = s;
        try { await fb.update(fb.ref(db, base), { state: s, updated: fb.serverTimestamp() }); }
        catch (e) { last = prev; allowed = false; console.error("LiveSync: write refused", e); render(); }
      };
      const signIn = async () => {
        try { await fb.signInWithPopup(auth, new fb.GoogleAuthProvider()); }
        catch (e) { console.error("LiveSync: sign-in failed", e); show("bad", "Sign-in failed. Try again.", [{ label: "Sign in with Google", onClick: signIn }]); }
      };
      const signOut = async () => {
        try { await fb.set(fb.ref(db, base + "/live"), false); } catch (e) { /* not allowed anyway */ }
        await fb.signOut(auth);
      };
      const copyUid = () => { navigator.clipboard?.writeText(user.uid).catch(() => {}); };

      render = () => {
        if (!user) return show("", "Presenter mode", [{ label: "Sign in with Google", onClick: signIn }]);
        if (allowed === null) return show("", "Checking access…");
        if (allowed === false) return show("bad", "This account can't broadcast. Put this UID in the database rules:",
          [{ html: h("span", "ls-uid", user.uid) }, { label: "Copy UID", onClick: copyUid }, { label: "Sign out", onClick: signOut }]);
        show(connected ? "on" : "", (connected ? "Live: viewers follow you" : "Reconnecting…") + " · " + (user.email || "signed in"),
          [{ label: "Sign out", onClick: signOut }]);
      };

      fb.onAuthStateChanged(auth, async u => {
        user = u; allowed = null; last = null; render();
        if (!u) return;
        try {
          const liveRef = fb.ref(db, base + "/live");
          await fb.set(liveRef, true);
          await fb.onDisconnect(liveRef).set(false);
          allowed = true; push();
        } catch (e) { allowed = false; console.error("LiveSync: write refused", e); }
        render();
      });
      setInterval(() => {
        if (!user || !allowed) return;
        const s = ser();
        if (s && s !== last) { clearTimeout(timer); timer = setTimeout(push, PUSH_DELAY_MS); }
      }, POLL_MS);
      render();
    } else {
      let follow = true, applied = null, remote = null, live = false;
      const apply = () => {
        if (!remote) return;
        try { o.applyState(JSON.parse(remote)); } catch (e) { console.error("LiveSync: could not apply state", e); }
        applied = ser();
      };
      const rejoin = () => { follow = true; apply(); render(); };

      render = () => {
        if (!connected) return show("", "Connecting…");
        if (!follow) return show(live ? "on" : "", "Exploring on your own", [{ label: "Follow presenter", onClick: rejoin }]);
        if (live) return show("on", "Live: following the presenter");
        show("", remote ? "Presenter offline: showing their last view" : "Presenter offline");
      };

      fb.onValue(fb.ref(db, base + "/live"), s => { live = s.val() === true; render(); });
      fb.onValue(fb.ref(db, base + "/state"), s => {
        remote = typeof s.val() === "string" ? s.val() : null;
        if (follow) apply();
        render();
      });
      setInterval(() => {
        if (follow && applied !== null && ser() !== applied) { follow = false; render(); }
      }, POLL_MS);
      render();
    }
  }

  window.LiveSync = { init };
})();
