// Performance and layout gates, measured in Chromium. Run through the
// Playwright MCP (browser_run_code_unsafe with filename=<this file>) while the
// gallery dev server runs (npm run gallery -w @nova/design-system).
//
// 1. One scroll container per view: at each viewport, for each screen and
//    state, count the elements whose content overflows vertically and that
//    scroll (overflow-y auto/scroll), plus the document itself. Must be <= 1.
//    Form fields are excluded on purpose: the composer's textarea scrolls its
//    own long draft (at most 200px or 30% of the main area), the one allowed
//    exception (README). The main area itself must not overflow: content
//    that spills out of it is cut off with nothing to scroll.
// 1b. Live resizing: load at 1440x900, then resize without reloading to each
//    smaller viewport and back up (large -> small -> large). After every
//    resize the sidebar must fit (no clipped rows, "All sessions" fully
//    visible) and the view must still have at most one scroll container.
// 1c. A long draft (30 lines, then a refused send so the "Not sent" line
//    shows too): the composer field stays within 40% of the main area, the
//    conversation keeps at least a quarter of it, and nothing (the hint
//    included) goes past the main area into the tab bar.
// 1d. Short phone windows (a phone on its side: 667x375, 740x360, 568x320;
//    and 390x500), in the phone layout with the tab bar: ready, hub offline
//    and service down (a notice above the conversation), with a 12-line draft
//    after a send, so the "Not sent" or "Queued" line shows. Nothing
//    overflows the main area, the conversation keeps its minimum (25% of the
//    main area), the field keeps at least one line, and the status lines
//    (feedback and hint) are fully inside the main area, above the tab bar.
// 1e. The desktop sidebar always shows the selected session (and "All
//    sessions", checked in 1) on Chat, down to 1024x360.
// 2. CLS (layout-shift entries without recent input) <= 0.1 and INP (the
//    slowest interaction's event duration) <= 200ms, for Chat and Home on
//    phone and desktop, while clicking tabs and session rows and typing.
async (page) => {
  const base = "http://127.0.0.1:5199/";
  const result = { overflow: [], overflowFailures: 0, resize: [], resizeFailures: 0, draft: [], draftFailures: 0, perf: [] };

  // Runs in the page. Form fields (textarea, input, select) are not counted:
  // the composer's own long draft is the one allowed inner scroll.
  const measure = () => {
    const scrolling = [];
    for (const el of document.querySelectorAll("*")) {
      if (el.matches("textarea, input, select")) continue;
      const oy = getComputedStyle(el).overflowY;
      if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight + 1) {
        scrolling.push(el.className || el.tagName.toLowerCase());
      }
    }
    const doc = document.scrollingElement;
    if (doc && doc.scrollHeight > window.innerHeight + 1) scrolling.push("document");
    const sidebarRows = document.querySelectorAll(".nova-sidebar .nova-session-row").length;
    const extra = document.querySelector(".nova-sidebar-extra");
    let sidebarClipped = extra ? extra.scrollHeight > extra.clientHeight + 1 : false;
    // "All sessions" must sit fully inside the sidebar box.
    const all = document.querySelector(".nova-sidebar .nova-session-all");
    if (extra && all) {
      const a = all.getBoundingClientRect();
      const b = extra.getBoundingClientRect();
      if (a.bottom > b.bottom + 1 || a.top < b.top - 1) sidebarClipped = true;
    }
    const main = document.querySelector(".nova-main");
    const mainOverflow = main ? Math.max(0, main.scrollHeight - main.clientHeight) : 0;
    // The selected session row, when the sidebar shows a list: must be fully inside it.
    let selectedShown = null;
    if (extra && extra.querySelector(".nova-session-row, .nova-session-all") && window.innerWidth > 760) {
      const sel = extra.querySelector(".nova-session-row[aria-current='page']");
      const b = extra.getBoundingClientRect();
      const r = sel?.getBoundingClientRect();
      selectedShown = !!r && r.top >= b.top - 1 && r.bottom <= b.bottom + 1;
    }
    return { scrolling, sidebarRows, sidebarClipped, mainOverflow, selectedShown };
  };
  const verdict = (r) => r.scrolling.length <= 1 && !r.sidebarClipped && r.mainOverflow <= 1;
  const describe = (r) =>
    `${r.scrolling.length} scrolling [${r.scrolling.join(", ")}]` + (r.mainOverflow > 1 ? ` · MAIN OVERFLOWS by ${r.mainOverflow}px` : "");

  // ---------- 1. scroll containers ----------
  const viewports = [[1440, 900], [1280, 720], [1100, 600], [1100, 480], [1024, 400], [1024, 360], [844, 390], [740, 360], [667, 375], [568, 320], [390, 844], [390, 500]];
  const screens = ["chat", "sessions", "home"];
  const states = ["ready", "loading", "empty", "error", "hub-offline", "service-down"];
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  for (const [w, h] of viewports) {
    await page.setViewportSize({ width: w, height: h });
    for (const screen of screens) {
      for (const state of states) {
        await page.goto(`${base}?screen=${screen}&state=${state}`);
        await page.waitForLoadState("networkidle");
        const r = await page.evaluate(measure);
        // 1e: on Chat, the open session is always in the sidebar.
        const selectedOk = !(screen === "chat" && state !== "empty" && r.selectedShown === false);
        const ok = verdict(r) && selectedOk;
        if (!ok) result.overflowFailures++;
        result.overflow.push(
          `${ok ? "ok  " : "FAIL"} ${w}x${h} ${screen}/${state}: ${describe(r)}` +
            (w > 760 ? ` · sidebar rows ${r.sidebarRows}${r.sidebarClipped ? " CLIPPED" : ""}${selectedOk ? "" : " SELECTED MISSING"}` : ""),
        );
      }
    }
  }

  // ---------- 1b. live resizing, no reload ----------
  const resizeSteps = [[1440, 900], [1280, 720], [1100, 600], [1100, 480], [1024, 400], [1100, 480], [1100, 600], [1280, 720], [1440, 900]];
  for (const screen of ["chat", "sessions"]) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}?screen=${screen}`);
    await page.waitForLoadState("networkidle");
    for (const [w, h] of resizeSteps) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(150);
      const r = await page.evaluate(measure);
      const ok = verdict(r);
      if (!ok) result.resizeFailures++;
      result.resize.push(
        `${ok ? "ok  " : "FAIL"} ${screen} resized to ${w}x${h}: ${describe(r)} · sidebar rows ${r.sidebarRows}${r.sidebarClipped ? " CLIPPED" : ""}`,
      );
    }
  }

  // ---------- 1c. long draft ----------
  for (const [w, h] of [[390, 500], [390, 844], [1024, 360], [1024, 400], [1440, 900]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(`${base}?screen=chat`);
    await page.waitForLoadState("networkidle");
    await page.click(".nova-composer textarea");
    for (let i = 1; i <= 30; i++) {
      await page.keyboard.type(`line ${i} of a long draft`);
      if (i < 30) await page.keyboard.press("Shift+Enter");
    }
    await page.click(".nova-composer button[aria-label='Send']");
    await page.waitForSelector(".nova-composer-feedback");
    const d = await page.evaluate(() => {
      const box = (s) => document.querySelector(s)?.getBoundingClientRect();
      const main = box(".nova-main");
      const list = box(".nova-message-list");
      const field = box(".nova-composer textarea");
      const hint = box(".nova-composer-hint");
      return { main: main.height, mainBottom: main.bottom, list: list.height, field: field.height, hintBottom: hint.bottom };
    });
    const r = await page.evaluate(measure);
    const ok =
      verdict(r) && d.field <= 0.4 * d.main + 1 && d.list >= 0.25 * d.main - 1 && d.hintBottom <= d.mainBottom + 1;
    if (!ok) result.draftFailures++;
    result.draft.push(
      `${ok ? "ok  " : "FAIL"} ${w}x${h} 30-line draft + Not sent: main ${Math.round(d.main)}px, field ${Math.round(d.field)}px (${Math.round((100 * d.field) / d.main)}%), conversation ${Math.round(d.list)}px (${Math.round((100 * d.list) / d.main)}%), hint ${d.hintBottom <= d.mainBottom + 1 ? "inside" : "PAST"} the main area · ${describe(r)}`,
    );
  }

  // ---------- 1d. short phone windows: notice + long draft + status lines ----------
  result.shortPhone = [];
  result.shortPhoneFailures = 0;
  for (const [w, h] of [[667, 375], [740, 360], [568, 320], [390, 500]]) {
    for (const state of ["ready", "hub-offline", "service-down"]) {
      await page.setViewportSize({ width: w, height: h });
      await page.goto(`${base}?screen=chat&state=${state}`);
      await page.waitForLoadState("networkidle");
      await page.click(".nova-composer textarea");
      const draft = async () => {
        for (let i = 1; i <= 12; i++) {
          await page.keyboard.type(`line ${i} of a long draft`);
          if (i < 12) await page.keyboard.press("Shift+Enter");
        }
      };
      // Send once (ready: refused, "Not sent"; offline/down: "Queued"), then a 12-line draft.
      await draft();
      await page.keyboard.press("Enter");
      await page.waitForSelector(".nova-composer-feedback");
      if (state === "ready") await page.keyboard.press("Control+A");
      await draft();
      // Typing clears a "Not sent" line: send once more so it shows with the draft.
      if (state === "ready") {
        await page.keyboard.press("Enter");
        await page.waitForSelector(".nova-composer-feedback");
      }
      const d = await page.evaluate(() => {
        const box = (s) => document.querySelector(s)?.getBoundingClientRect();
        const main = box(".nova-main");
        const list = box(".nova-message-list");
        const field = box(".nova-composer textarea");
        const fb = box(".nova-composer-feedback");
        const hint = box(".nova-composer-hint");
        const tab = box(".nova-tabbar");
        const inside = (r) => !!r && r.height > 0 && r.top >= main.top - 1 && r.bottom <= main.bottom + 1 && r.bottom <= tab.top + 1;
        return {
          main: main.height,
          list: list.height,
          field: field.height,
          lineHeight: parseFloat(getComputedStyle(document.querySelector(".nova-composer textarea")).lineHeight),
          fbInside: inside(fb),
          hintInside: inside(hint),
          feedback: document.querySelector(".nova-composer-feedback")?.textContent ?? "",
        };
      });
      const r = await page.evaluate(measure);
      const ok = verdict(r) && d.list >= 0.25 * d.main - 1 && d.field >= d.lineHeight - 1 && d.fbInside && d.hintInside;
      if (!ok) result.shortPhoneFailures++;
      result.shortPhone.push(
        `${ok ? "ok  " : "FAIL"} ${w}x${h} chat/${state}, 12-line draft + "${d.feedback}": main ${Math.round(d.main)}px, conversation ${Math.round(d.list)}px (${Math.round((100 * d.list) / d.main)}%), field ${Math.round(d.field)}px, status lines ${d.fbInside && d.hintInside ? "in view" : "OUT OF VIEW"} · ${describe(r)}`,
      );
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
      await page.keyboard.press("Enter"); await settle();
    },
    "chat-phone": async () => {
      await page.click(".nova-composer textarea");
      await page.keyboard.type("Merge #3 once Codex approves.", { delay: 30 }); await settle();
      await page.click(".nova-composer button[aria-label='Send']"); await settle();
      await page.click(".nova-header-back a"); await settle();
      await page.click(".nova-main .nova-session-row:has-text('Hub skeleton')"); await settle();
      await page.click(".nova-tab:has-text('Home')"); await settle();
      await page.click(".nova-tab:has-text('Chat')"); await settle();
    },
    "home-desktop": async () => {
      await page.click(".nova-button:has-text('Connect a home')"); await settle();
      await page.click(".nova-nav-item:has-text('Chat')"); await settle();
      await page.click(".nova-nav-item:has-text('Home')"); await settle();
    },
    "home-phone": async () => {
      await page.click(".nova-button:has-text('Connect a home')"); await settle();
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
