// Performance and layout gates, measured in Chromium. Run through the
// Playwright MCP (browser_run_code_unsafe with filename=<this file>) while the
// gallery dev server runs (npm run gallery -w @nova/design-system).
//
// 1. One scroll container per view: at each viewport, for each screen and
//    state, count the elements whose content overflows vertically and that
//    scroll (overflow-y auto/scroll), plus the document itself. Must be <= 1.
// 2. CLS (layout-shift entries without recent input) <= 0.1 and INP (the
//    slowest interaction's event duration) <= 200ms, for Chat and Home on
//    phone and desktop, while clicking tabs and session rows and typing.
async (page) => {
  const base = "http://127.0.0.1:5199/";
  const result = { overflow: [], overflowFailures: 0, perf: [] };

  // ---------- 1. scroll containers ----------
  const viewports = [[1440, 900], [1280, 720], [1100, 600], [1100, 480], [390, 844]];
  const screens = ["chat", "sessions", "home"];
  const states = ["ready", "hub-offline", "service-down"];
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  for (const [w, h] of viewports) {
    await page.setViewportSize({ width: w, height: h });
    for (const screen of screens) {
      for (const state of states) {
        await page.goto(`${base}?screen=${screen}&state=${state}`);
        await page.waitForLoadState("networkidle");
        const r = await page.evaluate(() => {
          const scrolling = [];
          for (const el of document.querySelectorAll("*")) {
            const oy = getComputedStyle(el).overflowY;
            if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight + 1) {
              scrolling.push(el.className || el.tagName.toLowerCase());
            }
          }
          const doc = document.scrollingElement;
          if (doc && doc.scrollHeight > window.innerHeight + 1) scrolling.push("document");
          const sidebarRows = document.querySelectorAll(".nova-sidebar .nova-session-row").length;
          const extra = document.querySelector(".nova-sidebar-extra");
          const sidebarClipped = extra ? extra.scrollHeight > extra.clientHeight + 1 : false;
          return { scrolling, sidebarRows, sidebarClipped };
        });
        const ok = r.scrolling.length <= 1 && !r.sidebarClipped;
        if (!ok) result.overflowFailures++;
        result.overflow.push(
          `${ok ? "ok  " : "FAIL"} ${w}x${h} ${screen}/${state}: ${r.scrolling.length} scrolling [${r.scrolling.join(", ")}]` +
            (w > 760 ? ` · sidebar rows ${r.sidebarRows}${r.sidebarClipped ? " CLIPPED" : ""}` : ""),
        );
      }
    }
  }

  // ---------- 2. CLS and INP ----------
  await page.addInitScript(() => {
    window.__cls = 0;
    window.__shifts = 0;
    window.__interactions = {};
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!e.hadRecentInput) {
          window.__cls += e.value;
          window.__shifts++;
        }
      }
    }).observe({ type: "layout-shift", buffered: true });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!e.interactionId) continue;
        const prev = window.__interactions[e.interactionId];
        if (!prev || e.duration > prev.duration) window.__interactions[e.interactionId] = { name: e.name, duration: e.duration };
      }
    }).observe({ type: "event", buffered: true, durationThreshold: 16 });
  });
  const settle = () => page.waitForTimeout(400);
  const flows = {
    "chat-desktop": async () => {
      await page.click(".nova-sidebar .nova-session-row:has-text('Hub skeleton')"); await settle();
      await page.click(".nova-sidebar .nova-session-row:has-text('Design system')"); await settle();
      await page.click(".nova-nav-item:has-text('Home')"); await settle();
      await page.click(".nova-nav-item:has-text('Chat')"); await settle();
      await page.click(".nova-session-all"); await settle();
      await page.click(".nova-main .nova-session-row:has-text('Design system')"); await settle();
      await page.click(".nova-composer textarea");
      await page.keyboard.type("Merge #3 once Codex approves.", { delay: 30 }); await settle();
    },
    "chat-phone": async () => {
      await page.click(".nova-composer textarea");
      await page.keyboard.type("Merge #3 once Codex approves.", { delay: 30 }); await settle();
      await page.click(".nova-header-back a"); await settle();
      await page.click(".nova-main .nova-session-row:has-text('Hub skeleton')"); await settle();
      await page.click(".nova-tab:has-text('Home')"); await settle();
      await page.click(".nova-tab:has-text('Chat')"); await settle();
    },
    "home-desktop": async () => {
      await page.click(".nova-tile:has-text('Porch light')"); await settle();
      await page.click(".nova-tile:has-text('Good night')"); await settle();
      await page.click(".nova-nav-item:has-text('Chat')"); await settle();
      await page.click(".nova-nav-item:has-text('Home')"); await settle();
    },
    "home-phone": async () => {
      await page.click(".nova-tile:has-text('Porch light')"); await settle();
      await page.click(".nova-tile:has-text('Good night')"); await settle();
      await page.click(".nova-tab:has-text('Chat')"); await settle();
      await page.click(".nova-tab:has-text('Home')"); await settle();
    },
  };
  for (const [name, flow] of Object.entries(flows)) {
    const [screen, device] = name.split("-");
    await page.setViewportSize(device === "phone" ? { width: 390, height: 844 } : { width: 1440, height: 900 });
    await page.goto(`${base}?screen=${screen}`);
    await page.waitForLoadState("networkidle");
    await settle();
    const load = await page.evaluate(() => ({ cls: window.__cls, shifts: window.__shifts }));
    await flow();
    const r = await page.evaluate(() => ({ cls: window.__cls, shifts: window.__shifts, interactions: Object.values(window.__interactions) }));
    const durations = r.interactions.map((i) => i.duration);
    const inp = durations.length ? Math.max(...durations) : null;
    result.perf.push({
      flow: name,
      clsOnLoad: Number(load.cls.toFixed(4)),
      clsTotal: Number(r.cls.toFixed(4)),
      layoutShifts: r.shifts,
      interactionsOver16ms: durations.length,
      inpMs: inp,
      gate: r.cls <= 0.1 && (inp === null || inp <= 200) ? "pass" : "FAIL",
    });
  }
  return result;
}
