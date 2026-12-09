/*
 * live-sync.js: one presenter drives a page, and every viewer's copy follows live.
 *
 * Backend: Firebase Realtime Database. Each page (artifact) gets its own namespace:
 *     /artifacts/<artifactId>/state    JSON string of the page state
 *     /artifacts/<artifactId>/live     true while the presenter is connected
 *     /artifacts/<artifactId>/scroll   JSON string of the presenter's scroll positions
 *     /artifacts/<artifactId>/pointer  JSON string of where the presenter's pointer is (or "null")
 *     /artifacts/<artifactId>/reset    server timestamp of the presenter's last Reset
 *     /artifacts/<artifactId>/mode     "gather", "free" or "scatter"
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
 * Viewers: open the plain URL. They follow the presenter, including scrolling; touching any
 * control or scrolling themselves lets them explore on their own, and "Follow presenter" puts
 * them back in sync. Pass scroll: false to init to sync state only.
 *
 * Scrolling: the page's position is sent as an anchor (the element under a line 25% down the
 * presenter's window, plus how far into it that line falls), so viewers with different screen
 * sizes see the same content. Scrollable panels inside the page are sent as fractions of their
 * scroll range and matched by id (or by their position in the DOM under the nearest id).
 *
 * Pointer: the presenter's pointer is sent as the element under it plus the position inside that
 * element. Viewers see a ghost cursor there, and receive the same pointer and mouse events
 * (over/enter/move/out/leave), so the page's own hover handlers (tooltips, highlights) run for
 * them too. CSS :hover can't be triggered from script; the hovered element gets the class
 * "ls-hover" instead, so a page can style .thing:hover, .thing.ls-hover alike. Elements are
 * matched by id, else by tag, classes and data-* attributes under the nearest id (give hover
 * targets data-* attributes for a robust match), else by DOM position. Pass pointer: false
 * to turn this off.
 *
 * Reset: pass initialState (a state object as getState would return it) and the presenter's bar
 * gets a Reset button. After a confirmation it applies that state, scrolls everything to the top,
 * and brings every viewer back to following, including viewers exploring on their own.
 *
 * Modes (the presenter's Gather · Free · Scatter switch):
 *   gather   every viewer follows; their own input is blocked (a transparent shield takes clicks,
 *            wheel, touch and keys), so they watch only. Pinch-zoom still works on phones.
 *   free     viewers choose: follow, or explore and come back with "Follow presenter".
 *   scatter  every viewer is set to the presenter's current state and scroll position, then
 *            explores on their own from there; no Follow button.
 * Modes only apply while the presenter is connected; if they drop out, viewers act as in free.
 * Reset sets the mode back to free.
 *
 * getState is polled every 200 ms and compared as a JSON string, so the page needs no hooks:
 * any change to the state it returns is broadcast.
 */
(function () {
  "use strict";
  const SDK = "https://www.gstatic.com/firebasejs/10.12.2/";
  const POLL_MS = 200, PUSH_DELAY_MS = 120;
  const OFFLINE_GRACE_MS = 20000;  // viewers wait this long before treating the presenter as gone

  const STYLE = `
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
  .ls-uid{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;opacity:.85;overflow-wrap:anywhere}
  .ls-ghost{position:fixed;left:0;top:0;z-index:9998;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;pointer-events:none;
    background:rgba(229,72,77,.35);border:2px solid #e5484d;box-shadow:0 0 0 2px rgba(255,255,255,.8)}
  .ls-ghost[hidden]{display:none}
  .ls-seg{display:inline-flex;border-radius:18px;overflow:hidden;background:rgba(127,127,127,.28)}
  .ls-bar .ls-seg button{border-radius:0;background:transparent;color:inherit;font-weight:500}
  .ls-bar .ls-seg button[aria-pressed=true]{background:var(--card,#fff);color:var(--ink,#1a1817);font-weight:600}
  .ls-shield{position:fixed;inset:0;z-index:9997;background:transparent;cursor:default;touch-action:pinch-zoom}
  .ls-shield[hidden]{display:none}`;

  function h(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  function makeBar() {
    const st = h("style"); st.textContent = STYLE; document.head.appendChild(st);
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

  /* ---------- scroll helpers ---------- */
  const PROBE = 0.25;  // reference line, as a fraction of window height
  function pathOf(el) {
    const parts = [];
    while (el && el !== document.body && el !== document.documentElement) {
      if (el.id) { parts.unshift("#" + CSS.escape(el.id)); return parts.join(">"); }
      const p = el.parentElement; if (!p) break;
      parts.unshift(el.tagName.toLowerCase() + ":nth-child(" + (Array.prototype.indexOf.call(p.children, el) + 1) + ")");
      el = p;
    }
    parts.unshift("body"); return parts.join(">");
  }
  const find = path => { try { return document.querySelector(path); } catch (e) { return null; } };
  function pinned(el) {  // inside something fixed or sticky: its screen position says nothing about page scroll
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) { const p = getComputedStyle(e).position; if (p === "fixed" || p === "sticky") return true; }
    return false;
  }
  const pageRange = () => Math.max(1, document.documentElement.scrollHeight - innerHeight);
  function captureScroll(panels) {
    const y = innerHeight * PROBE, w = { pf: scrollY / pageRange() };
    for (const fx of [0.5, 0.75, 0.25, 0.9, 0.1]) {
      let el = document.elementFromPoint(innerWidth * fx, y);
      if (!el || el.closest(".ls-bar")) continue;
      if (el instanceof SVGElement) el = el.closest("svg") || el;
      if (pinned(el)) continue;
      while (el.parentElement && el.parentElement !== document.body && el.getBoundingClientRect().height < 24) el = el.parentElement;
      const r = el.getBoundingClientRect();
      w.a = pathOf(el); w.f = +((y - r.top) / Math.max(1, r.height)).toFixed(4); break;
    }
    const sp = {};
    for (const [path, el] of panels) {
      if (!el.isConnected) { panels.delete(path); continue; }
      const range = el.scrollHeight - el.clientHeight;
      if (range > 0) sp[path] = +(el.scrollTop / range).toFixed(4);
    }
    return { w, s: sp };
  }
  function applyScroll(m) {
    if (!m) return;
    for (const [path, f] of Object.entries(m.s || {})) {  // panels first: they move what the window anchor measures
      const el = find(path); if (!el) continue;
      const range = el.scrollHeight - el.clientHeight; if (range > 0) el.scrollTop = f * range;
    }
    const w = m.w || {}, el = w.a ? find(w.a) : null;
    if (el && !pinned(el)) {
      const r = el.getBoundingClientRect();
      window.scrollTo(0, scrollY + r.top + w.f * r.height - innerHeight * PROBE);
    } else if (typeof w.pf === "number") window.scrollTo(0, w.pf * pageRange());
  }

  /* ---------- pointer helpers ---------- */
  const q = v => window.CSS.escape(v);
  function keyOf(el) {
    if (el.id) return "#" + q(el.id);
    const anc = el.parentElement && el.parentElement.closest("[id]");
    const data = Array.from(el.attributes).filter(a => a.name.startsWith("data-")).map(a => "[" + a.name + '="' + q(a.value) + '"]').join("");
    if (data) {
      const sel = (anc ? "#" + q(anc.id) + " " : "") + el.tagName.toLowerCase() + Array.from(el.classList).filter(c => c !== "ls-hover").map(c => "." + q(c)).join("") + data;
      try { if (document.querySelectorAll(sel).length === 1) return sel; } catch (e) { /* fall through */ }
    }
    return pathOf(el);
  }
  function fire(el, type, x, y) {
    if (!el || !el.isConnected) return;
    const Ev = type.startsWith("pointer") && window.PointerEvent ? PointerEvent : MouseEvent;
    el.dispatchEvent(new Ev(type, { bubbles: !/enter|leave/.test(type), cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, pointerId: 1, pointerType: "mouse", isPrimary: true }));
  }
  const chain = el => { const a = []; for (let e = el; e && e.nodeType === 1; e = e.parentElement) a.push(e); return a; };
  function makePointerReplay() {
    const ghost = h("div", "ls-ghost"); ghost.hidden = true; document.body.appendChild(ghost);
    let cur = null, x = 0, y = 0;
    const moveTo = (next) => {
      if (next === cur) return;
      const oldA = chain(cur), newA = chain(next);
      if (cur) {
        fire(cur, "pointerout", x, y); fire(cur, "mouseout", x, y);
        for (const e of oldA) if (!newA.includes(e)) { fire(e, "pointerleave", x, y); fire(e, "mouseleave", x, y); }
        if (cur.classList) cur.classList.remove("ls-hover");
      }
      if (next) {
        fire(next, "pointerover", x, y); fire(next, "mouseover", x, y);
        for (const e of newA.slice().reverse()) if (!oldA.includes(e)) { fire(e, "pointerenter", x, y); fire(e, "mouseenter", x, y); }
        if (next.classList) next.classList.add("ls-hover");
      }
      cur = next;
    };
    return m => {
      const el = m && find(m.k);
      if (!el) { ghost.hidden = true; moveTo(null); return; }
      const r = el.getBoundingClientRect();
      x = r.left + m.fx * r.width; y = r.top + m.fy * r.height;
      ghost.style.transform = "translate(" + x + "px," + y + "px)"; ghost.hidden = false;
      let t = (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight)
        ? document.elementsFromPoint(x, y).find(e => !e.closest(".ls-bar,.ls-shield,.ls-ghost")) : null;
      if (!t) t = el;
      moveTo(t);
      fire(t, "pointermove", x, y); fire(t, "mousemove", x, y);
    };
  }

  async function init(o) {
    const id = String(o.artifactId || "");
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) { console.error("LiveSync: artifactId must be lowercase letters, digits and hyphens"); return; }
    if (typeof o.getState !== "function" || typeof o.applyState !== "function") { console.error("LiveSync: getState and applyState are required"); return; }
    const presenter = new URLSearchParams(location.search).has("present");
    const syncScroll = o.scroll !== false, syncPointer = o.pointer !== false;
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
    let connected = false, onReconnect = () => {};
    let render = () => {};
    fb.onValue(fb.ref(db, ".info/connected"), s => {
      const was = connected; connected = s.val() === true;
      if (connected && !was) onReconnect();
      render();
    });
    // A hidden tab can be throttled until its connection lapses; nudge a reconnect when it comes back.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && !connected && fb.goOffline && fb.goOnline) { fb.goOffline(db); fb.goOnline(db); }
    });

    if (presenter) {
      const auth = fb.getAuth(app);
      let user = null, allowed = null, last = null, timer = null;

      const push = async () => {
        const s = ser(); if (!s || !user || !allowed || s === last) return;
        const prev = last; last = s;
        try { await fb.update(fb.ref(db, base), { state: s, updated: fb.serverTimestamp() }); setTimeout(scrolled, 400); }
        catch (e) { last = prev; allowed = false; console.error("LiveSync: write refused", e); render(); }
      };
      const signIn = async () => {
        try { await fb.signInWithPopup(auth, new fb.GoogleAuthProvider()); }
        catch (e) { console.error("LiveSync: sign-in failed", e); show("bad", "Sign-in failed. Try again.", [{ label: "Sign in with Google", onClick: signIn }]); }
      };
      let signingOut = false;
      const signOut = async () => {
        signingOut = true;
        try {
          await fb.onDisconnect(fb.ref(db, base + "/live")).cancel();
          await fb.set(fb.ref(db, base + "/mode"), "free");  // a deliberate exit releases everyone straight away
          await fb.set(fb.ref(db, base + "/live"), false); await fb.set(fb.ref(db, base + "/pointer"), "null");
        } catch (e) { /* not allowed anyway */ }
        await fb.signOut(auth); signingOut = false;
      };
      // Presence. The server runs onDisconnect whenever it loses this connection, even briefly, and each
      // registration is used up when it runs. So on every (re)connection: register again, then say we're live.
      let arming = null;
      const goLive = () => {
        if (!user || !allowed || !connected || signingOut) return arming;
        if (arming) return arming;
        arming = (async () => {
          try {
            const liveRef = fb.ref(db, base + "/live");
            await fb.onDisconnect(liveRef).set(false);
            if (syncPointer) await fb.onDisconnect(fb.ref(db, base + "/pointer")).set("null");
            await fb.set(liveRef, true);
            last = null; lastScroll = null; push(); scrolled();
          } catch (e) { console.error("LiveSync: could not go live", e); }
          finally { arming = null; }
        })();
        return arming;
      };
      onReconnect = () => { goLive(); };
      const copyUid = () => { navigator.clipboard?.writeText(user.uid).catch(() => {}); };
      let confirming = false, confirmTimer = null, mode = "free";
      const setMode = async m => {
        mode = m; render();
        clearTimeout(timer); await push();  // viewers get the latest state before the mode changes
        fb.set(fb.ref(db, base + "/mode"), m).catch(e => console.error("LiveSync: mode write refused", e));
      };
      const modeSwitch = () => {
        const g = h("span", "ls-seg"); g.setAttribute("role", "group"); g.setAttribute("aria-label", "Viewer mode");
        for (const [m, label, tip] of [["gather", "Gather", "Everyone follows you and can't explore"], ["free", "Free", "Viewers choose to follow or explore"], ["scatter", "Scatter", "Everyone explores on their own"]]) {
          const b = h("button", "", label); b.type = "button"; b.title = tip; b.setAttribute("aria-pressed", mode === m); b.onclick = () => setMode(m); g.append(b);
        }
        return g;
      };
      const askReset = () => { confirming = true; clearTimeout(confirmTimer); confirmTimer = setTimeout(cancelReset, 10000); render(); };
      const cancelReset = () => { confirming = false; clearTimeout(confirmTimer); render(); };
      const doReset = async () => {
        cancelReset();
        try { o.applyState(JSON.parse(JSON.stringify(o.initialState))); } catch (e) { console.error("LiveSync: reset failed", e); return; }
        window.scrollTo(0, 0);
        for (const el of panels.values()) if (el.isConnected) el.scrollTop = 0;
        await push();
        setMode("free");
        try { await fb.set(fb.ref(db, base + "/reset"), fb.serverTimestamp()); } catch (e) { console.error("LiveSync: reset write refused", e); }
        setTimeout(() => { window.scrollTo(0, 0); for (const el of panels.values()) if (el.isConnected) el.scrollTop = 0; scrolled(); }, 300);
      };
      const panels = new Map();
      let sTimer = null, lastScroll = null;
      const sendScroll = () => {
        sTimer = null; if (!syncScroll || !user || !allowed) return;
        const m = JSON.stringify(captureScroll(panels)); if (m === lastScroll) return;
        lastScroll = m; fb.set(fb.ref(db, base + "/scroll"), m).catch(e => console.error("LiveSync: scroll write refused", e));
      };
      const scrolled = e => {
        const t = e && e.target;
        if (t && t.nodeType === 1 && !t.closest(".ls-bar")) panels.set(pathOf(t), t);
        if (!sTimer) sTimer = setTimeout(sendScroll, 100);
      };
      if (syncScroll) { document.addEventListener("scroll", scrolled, true); addEventListener("resize", scrolled); }
      let pTimer = null, lastPtr = null, curPtr = null;
      const sendPtr = () => {
        pTimer = null; if (!syncPointer || !user || !allowed) return;
        const m = JSON.stringify(curPtr); if (m === lastPtr) return;
        lastPtr = m; fb.set(fb.ref(db, base + "/pointer"), m).catch(e => console.error("LiveSync: pointer write refused", e));
      };
      const pointed = p => { curPtr = p; if (!pTimer) pTimer = setTimeout(sendPtr, 50); };
      if (syncPointer) {
        document.addEventListener("pointermove", e => {
          const t = e.target;
          if (!t || t.nodeType !== 1 || t.closest(".ls-bar")) return pointed(null);
          const r = t.getBoundingClientRect(); if (!r.width || !r.height) return;
          pointed({ k: keyOf(t), fx: +((e.clientX - r.left) / r.width).toFixed(4), fy: +((e.clientY - r.top) / r.height).toFixed(4) });
        }, { capture: true, passive: true });
        document.documentElement.addEventListener("pointerleave", () => pointed(null));
        addEventListener("blur", () => pointed(null));
      }

      render = () => {
        if (!user) return show("", "Presenter mode", [{ label: "Sign in with Google", onClick: signIn }]);
        if (allowed === null) return show("", "Checking access…");
        if (allowed === false) return show("bad", "This account can't broadcast. Put this UID in the database rules:",
          [{ html: h("span", "ls-uid", user.uid) }, { label: "Copy UID", onClick: copyUid }, { label: "Sign out", onClick: signOut }]);
        if (confirming) return show("bad", "Reset the page to its starting state for everyone?",
          [{ label: "Yes, reset", onClick: doReset }, { label: "Cancel", onClick: cancelReset }]);
        show(connected ? "on" : "", (connected ? "Live" : "Reconnecting…") + " · " + (user.email || "signed in"),
          [{ html: modeSwitch() }].concat(o.initialState ? [{ label: "Reset", onClick: askReset }] : [], [{ label: "Sign out", onClick: signOut }]));
      };

      let watching = false;
      fb.onAuthStateChanged(auth, async u => {
        user = u; allowed = null; last = null; lastScroll = null; lastPtr = null; render();
        if (!u) return;
        try {
          await fb.set(fb.ref(db, base + "/live"), true);  // also tells us whether this account may write
          allowed = true;
        } catch (e) { allowed = false; console.error("LiveSync: write refused", e); }
        render();
        if (!allowed) return;
        await goLive();
        if (!watching) {
          watching = true;
          fb.onValue(fb.ref(db, base + "/mode"), s => { const v = s.val(); mode = v === "gather" || v === "scatter" ? v : "free"; if (!confirming) render(); });
          // Self-heal: if anything else sets live to false while we're connected (a late disconnect from a
          // reloaded or closed presenter tab, say), set it back.
          fb.onValue(fb.ref(db, base + "/live"), s => { if (s.val() !== true) setTimeout(goLive, 500); });
        }
      });
      setInterval(() => {
        if (!user || !allowed) return;
        const s = ser();
        if (s && s !== last) { clearTimeout(timer); timer = setTimeout(push, PUSH_DELAY_MS); }
      }, POLL_MS);
      render();
    } else {
      let follow = true, applied = null, remote = null, live = false, remoteScroll = null, remotePtr = null, mode = "free";
      let liveSeen = false, wobbly = false, graceTimer = null;
      const eff = () => live ? mode : "free";
      const shield = h("div", "ls-shield"); shield.hidden = true; document.body.appendChild(shield);
      const gathered = () => eff() === "gather";
      // While gathered, the viewer's own input never reaches the page.
      const block = e => {
        if (!gathered() || (e.target && e.target.closest && e.target.closest(".ls-bar"))) return;
        if (e.type === "keydown" && (e.ctrlKey || e.metaKey || e.altKey || /^F\d+$/.test(e.key))) return;  // browser shortcuts
        if (e.type === "touchmove" && e.touches && e.touches.length > 1) return;  // pinch-zoom
        e.preventDefault(); e.stopPropagation();
      };
      for (const t of ["wheel", "touchmove", "keydown"]) addEventListener(t, block, { capture: true, passive: false });
      const replay = syncPointer ? makePointerReplay() : () => {};
      const reapply = () => { if (!follow) return; if (syncScroll && remoteScroll) applyScroll(remoteScroll); replay(remotePtr); };
      const scrollSoon = () => {  // after the page has re-rendered, and once more after slower work
        requestAnimationFrame(() => requestAnimationFrame(reapply));
        setTimeout(reapply, 400);
      };
      const detach = () => { if (gathered()) return; follow = false; replay(null); render(); };
      const apply = () => {
        if (!remote) return;
        try { o.applyState(JSON.parse(remote)); } catch (e) { console.error("LiveSync: could not apply state", e); }
        applied = ser(); scrollSoon();
      };
      const rejoin = () => { follow = true; apply(); scrollSoon(); render(); };
      let resetSeen;  // the first value is whatever was there when this viewer arrived
      fb.onValue(fb.ref(db, base + "/reset"), s => {
        const v = s.val();
        if (resetSeen !== undefined && v !== resetSeen && eff() !== "scatter") rejoin();
        resetSeen = v;
      });
      if (syncScroll) {
        fb.onValue(fb.ref(db, base + "/scroll"), s => {
          try { remoteScroll = typeof s.val() === "string" ? JSON.parse(s.val()) : null; } catch (e) { remoteScroll = null; }
          if (follow && remoteScroll) { applyScroll(remoteScroll); replay(remotePtr); }
        });
        const KEYS = ["PageUp", "PageDown", "Home", "End", " ", "ArrowUp", "ArrowDown"];
        const ownScroll = e => {
          if (!follow) return;
          if (e.type === "keydown") {
            const t = e.target;
            if (!KEYS.includes(e.key) || (t && (t.isContentEditable || /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(t.tagName)))) return;
          }
          detach();
        };
        addEventListener("wheel", ownScroll, { passive: true });
        addEventListener("touchmove", ownScroll, { passive: true });
        addEventListener("keydown", ownScroll);
      }

      let lastEff = null;
      const enforce = () => {  // apply the mode when it changes
        const m = eff(); if (m === lastEff) return; lastEff = m;
        shield.hidden = m !== "gather";
        if (m === "gather") { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); if (!follow) rejoin(); }
        if (m === "scatter") {  // everyone starts from the presenter's latest state, then is released
          if (remote) { try { o.applyState(JSON.parse(remote)); } catch (e) { console.error("LiveSync: could not apply state", e); } }
          if (syncScroll && remoteScroll) { const sc = remoteScroll; requestAnimationFrame(() => requestAnimationFrame(() => applyScroll(sc))); setTimeout(() => applyScroll(sc), 400); }
          follow = false; replay(null);
        }
      };
      render = () => {
        enforce();
        if (!connected) return show("", "Connecting…");
        if (eff() === "gather") return show(wobbly ? "" : "on", wobbly ? "Gathered: presenter reconnecting…" : "Gathered: watching the presenter");
        if (eff() === "scatter") return show("bad", "Exploring on your own: the presenter has scattered the class");
        if (!follow) return show("bad", "Exploring on your own", [{ label: "Follow presenter", onClick: rejoin }]);
        if (live && wobbly) return show("", "Presenter reconnecting…");
        if (live) return show("on", "Live: following the presenter");
        show("", remote ? "Presenter offline: showing their last view" : "Presenter offline");
      };

      fb.onValue(fb.ref(db, base + "/mode"), s => { const v = s.val(); mode = v === "gather" || v === "scatter" ? v : "free"; render(); });
      fb.onValue(fb.ref(db, base + "/live"), s => {
        const v = s.val() === true;
        clearTimeout(graceTimer);
        if (v) { live = true; wobbly = false; liveSeen = true; }
        else if (live && liveSeen) {  // probably a blip: keep the mode for a while before letting go
          wobbly = true;
          graceTimer = setTimeout(() => { live = false; wobbly = false; remotePtr = null; replay(null); render(); }, OFFLINE_GRACE_MS);
        } else { live = false; wobbly = false; }
        render();
      });
      if (syncPointer) fb.onValue(fb.ref(db, base + "/pointer"), s => {
        try { remotePtr = typeof s.val() === "string" ? JSON.parse(s.val()) : null; } catch (e) { remotePtr = null; }
        if (follow) replay(remotePtr);
      });
      fb.onValue(fb.ref(db, base + "/state"), s => {
        remote = typeof s.val() === "string" ? s.val() : null;
        if (follow) apply();
        render();
      });
      setInterval(() => {
        if (follow && applied !== null && ser() !== applied) { if (gathered()) apply(); else detach(); }
      }, POLL_MS);
      render();
    }
  }

  window.LiveSync = { init };
})();
