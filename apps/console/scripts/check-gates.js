// Layout and performance gates for the real console against a real dev hub.
// Run through the Playwright MCP (browser_run_code_unsafe, filename=<this
// file>) while `npm run hub -- --dev-auth` and `npm run dev -w @nova/console`
// run, with at least one session holding messages. Sign in on the console in
// this tab first (the sign-in token is kept in the tab's sessionStorage, and
// every page this script opens is in the same tab).
//
// 1. One scroll container per view: at desktop 1440x900, 1440x600,
//    1440x768, 1440x1200 and 1100x600, phones 390x844 and 360x640, and
//    landscape phones 844x390 and 667x375, for Sessions, an open chat, the
//    seat page and Start a session, count the elements that overflow
//    vertically and scroll, plus the document. <= 1.
// 2. CLS (layout shifts without recent input) <= 0.1 and INP (the slowest
//    interaction's event duration) <= 200ms, for opening a session and
//    sending a message, on desktop and phone. Sending creates a real message
//    (the hub answers that no seat is connected).
// 3. Text contrast >= 4.5:1 (WCAG AA, normal text): every visible text
//    element's colour against its nearest opaque background, for every view
//    above plus the chat after a send (its notices), light and dark, 1440x900
//    and 390x844, 844x390 and 667x375. Disabled controls are left out (WCAG
//    exempts them). Placeholders count too: an empty field's ::placeholder
//    colour against the field's background.
// 4. The newest message stays in view after a send (review 1, B1): at every
//    size above, send in the open chat (the hub stores it and answers that no
//    seat is connected), then the list must be at its bottom and the saved
//    message above the composer. The message is deleted again afterwards.
async (page) => {
  const base = "http://127.0.0.1:5200/";
  await page.goto(base + "#sessions");
  const token = await page.evaluate(() => sessionStorage.getItem("nova-hub-token"));
  if (!token) throw new Error("sign in on the console in this tab first");
  const get = (u) => page.evaluate(async ([u, t]) => (await fetch(u, { headers: { authorization: `Bearer ${t}` } })).json(), [u, token]);
  const sessions = (await get(`${base}api/sessions`)).sessions;
  if (sessions.length < 2) throw new Error("start at least two sessions first");
  const counts = [];
  for (const s of sessions) counts.push((await get(`${base}api/sessions/${s.id}/messages`)).messages.length);
  const withMessages = sessions[counts.findIndex((n) => n > 0)] ?? sessions[0];
  const other = sessions.find((s) => s.id !== withMessages.id);
  // Every message this run sends is deleted again at the end, so the session is left as it was found.
  const initial = new Set((await get(`${base}api/sessions/${withMessages.id}/messages`)).messages.map((m) => m.id));
  const result = { overflow: [], overflowFailures: 0, perf: [], contrast: [], follow: [] };
  const sizes = [[1440, 900], [1440, 600], [1440, 768], [1440, 1200], [1100, 600], [390, 844], [360, 640], [844, 390], [667, 375]];

  const views = { sessions: "#sessions", chat: `#session/${withMessages.id}`, seat: `#session/${withMessages.id}/seat`, new: "#new" };
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  for (const [w, h] of sizes) {
    await page.setViewportSize({ width: w, height: h });
    for (const [name, hash] of Object.entries(views)) {
      await page.goto(base + hash);
      await page.reload();
      await page.waitForTimeout(900);
      const r = await page.evaluate(() => {
        const scrolling = [];
        for (const el of document.querySelectorAll("*")) {
          const oy = getComputedStyle(el).overflowY;
          if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight + 1) scrolling.push(el.className || el.tagName.toLowerCase());
        }
        const doc = document.scrollingElement;
        if (doc && doc.scrollHeight > window.innerHeight + 1) scrolling.push("document");
        const extra = document.querySelector(".nova-sidebar-extra");
        const sidebarClipped = extra && getComputedStyle(extra).display !== "none" ? extra.scrollHeight > extra.clientHeight + 1 : false;
        return { scrolling, sidebarClipped };
      });
      const ok = r.scrolling.length <= 1 && !r.sidebarClipped;
      if (!ok) result.overflowFailures++;
      result.overflow.push(`${ok ? "ok  " : "FAIL"} ${w}x${h} ${name}: ${r.scrolling.length} scrolling [${r.scrolling.join(", ")}]${r.sidebarClipped ? " sidebar CLIPPED" : ""}`);
    }
  }

  const lowestContrast = () =>
    page.evaluate(() => {
      const rgb = (c) => (c.match(/[\d.]+/g) || []).map(Number);
      const lum = ([r, g, b]) => {
        const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const bgOf = (el) => {
        for (let e = el; e; e = e.parentElement) {
          const c = rgb(getComputedStyle(e).backgroundColor);
          if (c.length >= 3 && (c[3] === undefined || c[3] === 1)) return c;
        }
        return [255, 255, 255];
      };
      let worst = { ratio: 99, text: "" };
      for (const el of document.querySelectorAll("body *")) {
        const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim() !== "");
        if (!own || el.closest("[disabled], [aria-disabled=true]") || el.matches("textarea, input")) continue;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        if (r.width === 0 || r.height === 0 || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
        const a = lum(rgb(cs.color)), b = lum(bgOf(el));
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        if (ratio < worst.ratio) worst = { ratio, text: el.textContent.trim().slice(0, 40) };
      }
      for (const el of document.querySelectorAll("textarea[placeholder], input[placeholder]")) {
        if (el.value !== "" || el.disabled || el.getBoundingClientRect().width === 0) continue;
        const a = lum(rgb(getComputedStyle(el, "::placeholder").color)), b = lum(bgOf(el));
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        if (ratio < worst.ratio) worst = { ratio, text: `placeholder: ${el.placeholder.slice(0, 30)}` };
      }
      return worst;
    });
  for (const theme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    for (const [w, h] of [[1440, 900], [390, 844], [844, 390], [667, 375]]) {
      await page.setViewportSize({ width: w, height: h });
      for (const [name, hash] of [...Object.entries(views), ["chat after send", views.chat]]) {
        await page.goto(base + hash);
        await page.reload();
        await page.waitForTimeout(900);
        if (name === "chat after send") {
          await page.fill("textarea[name=message]", "Contrast check: the notices after a send.");
          await page.click("button[aria-label=Send]");
          await page.waitForTimeout(900);
        }
        const c = await lowestContrast();
        result.contrast.push(`${c.ratio >= 4.5 ? "ok  " : "FAIL"} ${theme} ${w}x${h} ${name}: lowest ${c.ratio.toFixed(2)}:1 ("${c.text}")`);
      }
    }
  }
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });

  const lastId = async () => (await get(`${base}api/sessions/${withMessages.id}/messages`)).messages.at(-1)?.id;
  const del = (id) => page.evaluate(async ([u, t]) => fetch(u, { method: "DELETE", headers: { authorization: `Bearer ${t}` } }), [`${base}api/sessions/${withMessages.id}/messages/${id}`, token]);
  for (const [w, h] of sizes) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(base + views.chat);
    await page.reload();
    await page.waitForTimeout(900);
    const before = await lastId();
    await page.fill("textarea[name=message]", `Follow check at ${w}x${h}.`);
    await page.click("button[aria-label=Send]");
    await page.waitForTimeout(1200);
    const r = await page.evaluate(() => {
      const l = document.querySelector(".nova-message-list");
      const msgs = l.querySelectorAll(".nova-message");
      const last = msgs[msgs.length - 1];
      return { gap: Math.round(l.scrollHeight - l.clientHeight - l.scrollTop), below: Math.round(last.getBoundingClientRect().bottom - l.getBoundingClientRect().bottom), saved: last.textContent.includes("Saved · nothing answered") };
    });
    const ok = r.gap <= 2 && r.below <= 0 && r.saved;
    result.follow.push(`${ok ? "ok  " : "FAIL"} ${w}x${h}: ${r.gap}px from the bottom, last message ${r.below <= 0 ? "in view" : `${r.below}px under the list`}${r.saved ? ", marked Saved · nothing answered" : ", NOT the saved message"}`);
    const added = await lastId();
    if (added && added !== before) await del(added);
  }

  await page.addInitScript(() => {
    window.__cls = 0;
    window.__interactions = {};
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (!e.hadRecentInput) window.__cls += e.value;
    }).observe({ type: "layout-shift", buffered: true });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!e.interactionId) continue;
        const prev = window.__interactions[e.interactionId];
        if (!prev || e.duration > prev.duration) window.__interactions[e.interactionId] = { name: e.name, duration: e.duration };
      }
    }).observe({ type: "event", buffered: true, durationThreshold: 16 });
  });
  const settle = () => page.waitForTimeout(700);
  const measure = async (label, start, flow) => {
    await page.goto(base + start);
    await page.reload();
    await settle();
    await page.evaluate(() => {
      window.__cls = 0;
      window.__interactions = {};
    });
    await flow();
    await settle();
    const m = await page.evaluate(() => ({ cls: window.__cls, inp: Math.max(0, ...Object.values(window.__interactions).map((i) => i.duration)), n: Object.keys(window.__interactions).length }));
    result.perf.push(`${m.cls <= 0.1 && m.inp <= 200 ? "ok  " : "FAIL"} ${label}: CLS ${m.cls.toFixed(4)}, INP ${Math.round(m.inp)}ms (${m.n} interactions over 16ms)`);
  };
  const row = (scope, s) => page.locator(`${scope} .nova-session-row[href="#session/${s.id}"]`).first();
  const send = async (text) => {
    await page.click("textarea[name=message]");
    await page.keyboard.type(text, { delay: 15 });
    await page.click("button[aria-label=Send]");
  };

  await page.setViewportSize({ width: 1440, height: 900 });
  await measure("desktop open session (sidebar rows)", "#sessions", async () => {
    await row(".nova-sidebar", withMessages).click(); await settle();
    await row(".nova-sidebar", other).click(); await settle();
    await row(".nova-sidebar", withMessages).click();
  });
  await measure("desktop send message", views.chat, async () => send("Gate check from the console: measuring layout shift while sending."));
  await page.setViewportSize({ width: 390, height: 844 });
  await measure("phone open session (list, back, list)", "#sessions", async () => {
    await row(".nova-main", withMessages).click(); await settle();
    await page.click(".nova-header-back a"); await settle();
    await row(".nova-main", other).click();
  });
  await measure("phone send message", views.chat, async () => send("Gate check from the phone layout: measuring layout shift while sending."));
  for (const m of (await get(`${base}api/sessions/${withMessages.id}/messages`)).messages) if (!initial.has(m.id)) await del(m.id);
  return result;
}
