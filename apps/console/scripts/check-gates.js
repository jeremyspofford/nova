// Layout and performance gates for the real console against a real dev hub.
// Run through the Playwright MCP (browser_run_code_unsafe, filename=<this
// file>) while `npm run hub -- --dev-auth` and `npm run dev -w @nova/console`
// run, with at least one session holding messages. Sign in on the console in
// this tab first (the sign-in token is kept in the tab's sessionStorage, and
// every page this script opens is in the same tab).
//
// 1. One scroll container per view: at 1440x900, 1100x600 and 390x844, for
//    Sessions, an open chat, the seat page and Start a session, count the
//    elements that overflow vertically and scroll, plus the document. <= 1.
// 2. CLS (layout shifts without recent input) <= 0.1 and INP (the slowest
//    interaction's event duration) <= 200ms, for opening a session and
//    sending a message, on desktop and phone. Sending creates a real message
//    (the hub answers that no seat is connected).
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
  const result = { overflow: [], overflowFailures: 0, perf: [] };

  const views = { sessions: "#sessions", chat: `#session/${withMessages.id}`, seat: `#session/${withMessages.id}/seat`, new: "#new" };
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  for (const [w, h] of [[1440, 900], [1100, 600], [390, 844]]) {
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
  return result;
}
