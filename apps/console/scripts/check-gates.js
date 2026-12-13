// Layout and performance gates for the real console against a real dev hub.
// Run through the Playwright MCP (browser_run_code_unsafe, filename=<this
// file>) while `npm run hub -- --dev-auth` and `npm run dev -w @nova/console`
// run, with at least one session holding messages. Sign in on the console in
// this tab first (the sign-in token is kept in the tab's sessionStorage, and
// every page this script opens is in the same tab).
//
// 1. One scroll container per view: at desktop 1440x900, 1440x600,
//    1440x768, 1440x1200 and 1100x600, phones 390x844 and 360x640, and
//    landscape phones 844x390, 667x375 and 568x320 (iPhone SE), for Sessions, an open chat, the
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
//    message above the composer. Review 3 (B3): the send is made from a
//    scrolled-up position too (the list scrolled to its top first); sending
//    must bring the list to the bottom all the same. The messages are
//    deleted again afterwards.
// 5. The composer stays whole with every notice combination (review 2, B2):
//    at every size above, with each combination of the chat's notices
//    showing (nothing connected, a refused delete, the failure after a real
//    send, the hub offline, two seat moves), the composer is not squeezed
//    (its content fits: height >= scrollHeight), its field is at least one
//    control tall, inside the window, and unobscured: the element at its
//    centre and at both ends of its middle line is the field itself (not
//    the tab bar or anything else). A refused delete and the moves are
//    simulated with page.route (today's hub refuses no owner's delete and
//    has no seat to move to); the offline notice is the hub's routes
//    aborted, then the console's own refresh. Review 3 (B4): with a status
//    line too ("Not confirmed" after a send with the hub's routes aborted,
//    "Not sent" with the hub's long location-changed refusal), the status
//    line is inside the window and unobscured, and the hint is either the
//    same or hidden (display: none) because a status line took its row.
// 6. Single line breaks show (review 2, B3): a list message and a code-like
//    message render one line per line of text, indentation kept, at
//    1440x900 and 390x844. The run posts both and deletes them afterwards.
// 7. Start a session keeps its room (review 4, N5): at the landscape phone
//    sizes, with the hub's long 503 (simulated with page.route) showing, the
//    page's scroll region is as tall as without it, and the notice is inside
//    it and in view.
// 8. Activity, layout (needs a hub with at least one running run, one that can
//    be paused, and one that waits for an answer; no sessions needed): at every
//    size, the list, the list asking before a stop, the list with the hub's
//    routes aborted, a running run's page, and a waiting run's page (plain,
//    and with a 12-line draft and a "Not sent" line): at most one scroll
//    region, nothing past the main area or the window's width; on phones every
//    button and link in view is at least 44px tall and buttons 44px wide (and
//    Pause, Stop and the like on an 844x390 touch screen); the
//    answer field is whole, inside the window and unobscured.
// 9. Activity, contrast >= 4.5:1 for the same views, light and dark.
//    (Gate 10 also opens a run's page and changes the run under it, at four
//    sizes: Stop must stay where it is.)
// 10. Activity, CLS <= 0.1 and INP <= 200ms, desktop and phone: 12 s of live
//    updates (the hub's progress, ticking times); a run paused and resumed
//    from elsewhere; pausing, resuming and asking to stop by hand; opening a
//    run and typing an answer; a stop question whose run ends and a pause
//    refused late, in the list (no row may move).
// 11. Activity, a run's page, at gate 1's sizes and 390x664, 375x667, 390x420
//    and 360x360 (a keyboard open): with long questions, progress, results,
//    drafts and notices, some place it can be scrolled to shows Stop, Pause and
//    every notice's button whole, as what a tap there hits; and the first and
//    the last line of the text. A page opened on a run that asks shows the
//    question, or the button that goes to it. A stop, pause or resume that
//    failed, or may have, is said in the header without scrolling, and leads
//    to why. Simulated with page.route.
// 12. Formatted replies (the list simulated with page.route), at 320x640,
//    390x844, 667x375, 1280x800 and 1440x900, light and dark: a hostile reply (HTML,
//    script links, images) and one with wide code and a wide table. Nothing is
//    asked of any other address, no element of its own making appears, the
//    page never scrolls sideways (the code and the table do, inside
//    themselves), text contrast >= 4.5:1. And links amid right-to-left text
//    (an invisible mark, Hebrew, Arabic with its digits, neighbours, an
//    image, a list wrapping, a table), look-alike letters (paypaI, lI1) and a
//    fake "(site)" typed after a link, in and out of a quote: on screen, each
//    link's own site chip is drawn inside the link, and nothing else in a
//    reply has the chip's fill or any drawing. Tables with links, made for 2
//    to 24 columns (links first, middle and last; long words and short), also
//    at 1280x800: whenever any of a link's words are in view across (inside
//    everything that clips it, tables and code scrolled to every position),
//    its whole chip is; no cell of a table with links is under 6rem wide; no
//    control's tap area is over a link; nothing Tab reaches is in a box too
//    small to see; combining marks never widen the page.
// 13. Stop (the hub's stream simulated in the page): a double click on Send
//    sends once and stops nothing; Stop is whole, at least 44px on phones, and
//    Send does not move when it comes or goes; with 1500 messages and a long
//    reply streaming in, typing and pressing Stop INP <= 200ms; pressed twice
//    it asks the hub once, and the draft stays. Also at 1280x800 and 390x844
//    with one list growing from 9 KB at about 1,000 characters a second,
//    typing for 10 s of it. And from the hub itself (opts.fakeCli): a list of
//    1500 items over its own stream at 1280x800, typing for 9 s of it, three
//    runs, each INP <= 200ms (in a browser that shows typing by itself).
// opts.only: the gate numbers to run (e.g. [4, 5]); the chat's (1-7, 12, 13) when left out.
// opts.base: the console's address, when it is not the dev server's.
// opts.fakeCli: the seats run the test fixture's fake CLI (tests/fixtures/fake-cli), so gate 13 can ask for a long list.
async (page, opts = {}) => {
  const only = opts.only ?? [1, 2, 3, 4, 5, 6, 7, 12, 13];
  const run = (n) => only.includes(n);
  const base = opts.base ?? "http://127.0.0.1:5200/";
  await page.goto(base + "#sessions");
  const token = await page.evaluate(() => sessionStorage.getItem("nova-hub-token"));
  if (!token) throw new Error("sign in on the console in this tab first");
  const get = (u) => page.evaluate(async ([u, t]) => (await fetch(u, { headers: { authorization: `Bearer ${t}` } })).json(), [u, token]);
  const chat = only.some((n) => n <= 7 || n >= 12);
  const sessions = !chat ? [] : (await get(`${base}api/sessions`)).sessions;
  if (chat && sessions.length < 2) throw new Error("start at least two sessions first");
  const counts = [];
  for (const s of sessions) counts.push((await get(`${base}api/sessions/${s.id}/messages`)).messages.length);
  const withMessages = sessions[counts.findIndex((n) => n > 0)] ?? sessions[0];
  const other = sessions.find((s) => s.id !== withMessages.id);
  // Every message this run sends is deleted again at the end, so the session is left as it was found.
  const initial = new Set(!chat ? [] : (await get(`${base}api/sessions/${withMessages.id}/messages`)).messages.map((m) => m.id));
  const result = { overflow: [], overflowFailures: 0, perf: [], contrast: [], follow: [], composer: [], composerFailures: 0, lineBreaks: [], newSession: [], replies: [], stop: [], activity: [], activityFailures: 0 };
  const sizes = [[1440, 900], [1440, 600], [1440, 768], [1440, 1200], [1100, 600], [390, 844], [360, 640], [844, 390], [667, 375], [568, 320]];

  const views = !chat ? {} : { sessions: "#sessions", chat: `#session/${withMessages.id}`, seat: `#session/${withMessages.id}/seat`, new: "#new" };
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  for (const [w, h] of run(1) ? sizes : []) {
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
  // ---- 8, 9, 10. Activity.
  if (run(8) || run(9) || run(10) || run(11)) {
    const agents = (await get(`${base}api/agents`)).agents;
    const pick = (what, f) => agents.find(f) ?? (() => { throw new Error(`the hub needs ${what}`); })();
    const running = pick("a running run that is not a coordinator", (v) => v.run.status === "running" && !agents.some((x) => x.run.parentRunId === v.run.id));
    const waiting = pick("a run waiting for an answer", (v) => v.run.status === "parked");
    const go = async (hash) => {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await page.goto(base + hash);
      await page.reload();
      await page.waitForTimeout(900);
    };
    const abort = async () => {
      await page.route("**/api/**", (r) => r.abort());
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.waitForTimeout(600);
    };
    const scenes = {
      "list": () => go("#activity"),
      "list, asking before a stop": async () => { await go("#activity"); await page.locator(".nova-activity-actions button[aria-label^='Stop']").first().click(); },
      "list, hub away": async () => { await go("#activity"); await abort(); },
      "run": () => go(`#activity/${running.run.id}`),
      "run, waiting": () => go(`#activity/${waiting.run.id}`),
      "run, waiting, long draft + Not sent": async () => {
        await go(`#activity/${waiting.run.id}`);
        await abort();
        await page.fill("textarea[name=message]", Array.from({ length: 12 }, (_, i) => `draft line ${i + 1}`).join("\n"));
        await page.click("button[aria-label=Send]");
        await page.waitForSelector(".nova-composer-feedback");
      },
    };
    const done = async () => {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("nova-draft:")).forEach((k) => sessionStorage.removeItem(k)));
    };
    for (const [w, h] of run(8) ? sizes : []) {
      await page.setViewportSize({ width: w, height: h });
      for (const [name, make] of Object.entries(scenes)) {
        await make();
        const bad = await page.evaluate(() => {
          const bad = [];
          const scrolling = [...document.querySelectorAll("*")].filter((el) => !el.matches("textarea") && /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1);
          const doc = document.scrollingElement;
          if (scrolling.length > 1) bad.push(`${scrolling.length} scroll regions`);
          if (doc.scrollHeight > innerHeight + 1 || doc.scrollWidth > innerWidth) bad.push("the document scrolls");
          const main = document.querySelector(".nova-main");
          if (main.scrollHeight > main.clientHeight + 1) bad.push("main overflows");
          const right = main.getBoundingClientRect().right + 0.5;
          for (const el of main.querySelectorAll("*")) if (el.getBoundingClientRect().right > right && !el.closest(".nova-activity-title, .nova-activity-line, .nova-activity-rest")) { bad.push(`past the right edge: ${el.className || el.tagName}`); break; }
          if (innerWidth <= 760) {
            for (const el of document.querySelectorAll("main button, main a, .nova-tab")) {
              const r = el.getBoundingClientRect();
              if (r.height > 0 && (r.height < 43.5 || (el.tagName === "BUTTON" && r.width < 43.5))) bad.push(`small target ${Math.round(r.width)}x${Math.round(r.height)}: ${el.getAttribute("aria-label") ?? el.textContent}`);
            }
          }
          const f = document.querySelector("textarea");
          if (f) {
            const c = f.closest(".nova-composer");
            const r = f.getBoundingClientRect();
            if (c.scrollHeight > c.getBoundingClientRect().height + 1) bad.push("the composer is squeezed");
            if (r.top < 0 || r.bottom > innerHeight) bad.push("the field is outside the window");
            if (document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) !== f) bad.push("the field is obscured");
            if (document.querySelector(".nova-page").clientHeight < 48) bad.push(`the page has ${document.querySelector(".nova-page").clientHeight}px`);
          }
          return bad;
        });
        if (bad.length > 0) result.activityFailures++;
        result.activity.push(`${bad.length === 0 ? "ok  " : "FAIL"} ${w}x${h} ${name}${bad.length > 0 ? `: ${bad.join("; ")}` : ""}`);
        await done();
      }
    }
    // A phone on its side is wider than the phone layout, and still a finger.
    if (run(8)) {
      const touch = await page.context().browser().newContext({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true });
      const p = await touch.newPage();
      await p.goto(base);
      await p.evaluate((t) => sessionStorage.setItem("nova-hub-token", t), token);
      for (const hash of ["#activity", `#activity/${running.run.id}`]) {
        await p.goto(base + hash);
        await p.reload();
        await p.waitForTimeout(900);
        const small = await p.locator(".nova-activity-actions button, .nova-actions button").evaluateAll((els) => els.map((el) => [el.getBoundingClientRect(), el.getAttribute("aria-label") ?? el.textContent]).filter(([r]) => r.width < 43.5 || r.height < 43.5).map(([r, name]) => `${r.width}x${r.height} ${name}`));
        if (small.length > 0) result.activityFailures++;
        result.activity.push(`${small.length === 0 ? "ok  " : "FAIL"} 844x390 touch ${hash}${small.length > 0 ? `: small ${small.join("; ")}` : ""}`);
      }
      await touch.close();
    }
    // A run's page while the run changes: the hub's own list, with that run changed on the way (page.route).
    let how = {};
    let at;
    const id = running.run.id;
    const changed = (v) => ({ ...v, ...how.view, run: { ...v.run, status: "running", progress: "counted 3 of 87 files", ...how.run } });
    const set = async (run, view = {}) => {
      how = { run: { ...run, updatedAt: new Date().toISOString() }, view: { doing: "counted 3 of 87 files", waiting: undefined, ...view } };
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.waitForTimeout(1200);
    };
    const ends = { finishedAt: new Date().toISOString() };
    const limit = { status: "parked", parkedQuestion: "Every seat this run can use is at its usage limit (claude-sub until 2026-12-07T02:02:00.000Z). Answer to let it continue on the next free seat, or stop it." };
    const short = { status: "parked", parkedQuestion: "docs/adr has four decision records and a README. Should the README count as one of them?" };
    const paused = { status: "paused", pauseReason: "owner" };
    const answer = async () => { await page.fill("textarea", "Yes."); await page.keyboard.press("Enter"); await page.waitForTimeout(2500); };
    const show = async (start, view = {}) => {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      how = { run: start, view: { doing: "counted 3 of 87 files", ...view } };
      const list = async (r) => { if (how.away) return r.abort(); const res = await r.fetch(); const b = await res.json(); await r.fulfill({ response: res, json: { agents: b.agents.map((v) => (v.run.id === id ? changed(v) : v)) } }); };
      const one = async (r) => { const res = await r.fetch(); await r.fulfill({ response: res, json: changed(await res.json()) }); };
      const act = async (r) => {
        if (how.lost) return r.abort("connectionreset");
        await new Promise((ok) => setTimeout(ok, 700));
        if (how.refuse) return r.fulfill({ status: 403, json: { error: { code: "permission-denied", message: "not the owner", retryable: false } } });
        const run = r.request().url().endsWith("/pause") ? paused : {};
        how = { run: { ...run, updatedAt: new Date().toISOString() }, view: { doing: "counted 3 of 87 files" } };
        await r.fulfill({ json: changed(running).run });
      };
      await page.goto(base);
      await page.route(/\/api\/agents$/, list);
      await page.route(new RegExp(`/api/agents/${id}$`), one);
      await page.route(new RegExp(`/api/agents/${id}/\\w+$`), act);
    };
    const forget = async () => {
      await done();
      await page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("nova-asked:")).forEach((k) => sessionStorage.removeItem(k)));
    };
    const open = async (hash) => { await page.goto(base + hash); await page.reload(); await page.waitForTimeout(900); };
    for (const theme of run(9) ? ["light", "dark"] : []) {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      for (const [w, h] of [[1440, 900], [390, 844]]) {
        await page.setViewportSize({ width: w, height: h });
        for (const [name, make] of Object.entries(scenes)) {
          await make();
          await page.waitForTimeout(300);
          const c = await lowestContrast();
          if (c.ratio < 4.5) result.activityFailures++;
          result.activity.push(`${c.ratio >= 4.5 ? "ok  " : "FAIL"} contrast ${theme} ${w}x${h} ${name}: lowest ${c.ratio.toFixed(2)}:1 ("${c.text}")`);
          await done();
        }
      }
    }
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    if (run(10)) {
      await page.addInitScript(() => {
        window.__shifts = [];
        window.__events = [];
        new PerformanceObserver((l) => l.getEntries().forEach((e) => !e.hadRecentInput && window.__shifts.push(e.value))).observe({ type: "layout-shift", buffered: true });
        new PerformanceObserver((l) => l.getEntries().forEach((e) => e.interactionId && window.__events.push(e.duration))).observe({ type: "event", buffered: true, durationThreshold: 16 });
      });
      const post = (action) => page.evaluate(async ([u, t]) => void (await fetch(u, { method: "POST", headers: { authorization: `Bearer ${t}` } })), [`${base}api/agents/${running.run.id}/${action}`, token]);
      const own = (verb) => page.locator(`.nova-activity-item:not(:has(.nova-activity)):has(#nova-activity-${running.run.id}) button[aria-label^="${verb}"]`);
      const flows = {
        "12 s of live updates": ["#activity", () => page.waitForTimeout(12_000)],
        "paused and resumed from elsewhere": ["#activity", async () => { await post("pause"); await page.waitForTimeout(1500); await post("resume"); await page.waitForTimeout(1500); }],
        "the hub goes away": ["#activity", abort],
        "a coordinator and its subagents stopped from elsewhere (one per size)": ["#activity", async () => {
          const now = (await get(`${base}api/agents`)).agents;
          const live = (v) => ["running", "parked", "queued", "paused"].includes(v.run.status);
          const top = now.filter((v) => live(v) && !v.run.parentRunId && v.run.id !== running.run.id && v.run.id !== waiting.run.id && v.run.id !== waiting.run.parentRunId);
          const target = top.find((v) => now.some((x) => x.run.parentRunId === v.run.id)) ?? top[0];
          await page.evaluate(async ([u, t]) => void (await fetch(u, { method: "POST", headers: { authorization: `Bearer ${t}` } })), [`${base}api/agents/${target.run.id}/stop`, token]);
          await page.waitForTimeout(2500);
        }],
        "pause, resume, ask to stop, keep": ["#activity", async () => {
          await own("Pause").click(); await own("Resume").waitFor(); await page.waitForTimeout(700);
          await own("Resume").click(); await own("Pause").waitFor(); await page.waitForTimeout(700);
          await own("Stop").click(); await page.waitForTimeout(700);
          await page.click("text=Keep it going"); await page.waitForTimeout(700);
        }],
        "open a run, type an answer": ["#activity", async () => { await page.click(`#nova-activity-${waiting.run.id}`); await page.waitForTimeout(700); await page.click("textarea"); await page.keyboard.type("Count the four records only.", { delay: 20 }); await page.waitForTimeout(700); await done(); }],
      };
      for (const [w, h] of [[1440, 900], [390, 844]]) {
        await page.setViewportSize({ width: w, height: h });
        for (const [name, [hash, flow]] of Object.entries(flows)) {
          await go(hash);
          await page.evaluate(() => { window.__shifts = []; window.__events = []; });
          await flow();
          const m = await page.evaluate(() => ({ cls: window.__shifts.reduce((a, b) => a + b, 0), inp: Math.max(0, ...window.__events), n: window.__events.length }));
          const ok = m.cls <= 0.1 && m.inp <= 200;
          if (!ok) result.activityFailures++;
          result.activity.push(`${ok ? "ok  " : "FAIL"} ${w}x${h} ${name}: CLS ${m.cls.toFixed(4)}, INP ${Math.round(m.inp)}ms (${m.n} events over 16ms)`);
        }
      }
      // The list, while a run ends under its stop question, or an action fails late: no row moves.
      const inList = {
        "the stop question, then it ends": async () => { await page.click(`[id="run-${id}-stop"]`); return async () => { how = { run: { status: "succeeded", summary: "87 files", ...ends }, view: { doing: "87 files" } }; await page.waitForTimeout(5500); }; }, // By the refresh: a return sorts.
        "a pause refused, late": async () => async () => { how.refuse = true; await page.click(`[id="run-${id}-toggle"]`); await page.waitForTimeout(1800); },
      };
      for (const [w, h] of [[390, 844], [375, 667], [1440, 900]]) {
        await page.setViewportSize({ width: w, height: h });
        for (const [name, start] of Object.entries(inList)) {
          await show({});
          await open("#activity");
          const then = await start();
          await page.waitForTimeout(900);
          const ys = () => page.evaluate(() => [...document.querySelectorAll(".nova-activity-link, .nova-confirm, .nova-confirm button")].map((e) => { const r = e.getBoundingClientRect(); return `${Math.round(r.x)} ${Math.round(r.y + document.querySelector(".nova-page").scrollTop)}`; }).join());
          const y = await ys();
          await page.evaluate(() => { window.__shifts = []; });
          await then();
          const now = await ys();
          const cls = await page.evaluate(() => window.__shifts.reduce((a, b) => a + b, 0));
          const ok = cls <= 0.1 && y === now;
          if (!ok) result.activityFailures++;
          result.activity.push(`${ok ? "ok  " : "FAIL"} ${w}x${h} the list: ${name}: CLS ${cls.toFixed(4)}, ${y === now ? "no row moves" : "rows move"}`);
          await forget();
        }
      }
      const cases = {
        "asks": [{}, () => set(short)],
        "asks, at its usage limit": [{}, () => set(limit)],
        "asks a long question": [{}, () => set({ ...short, parkedQuestion: "Which of these folders should be counted as well? ".repeat(30) })],
        "answered elsewhere": [limit, () => set({})],
        "answered here, a 0.7 s hub": [short, answer],
        "asks something else, an answer typed": [short, async () => { await page.fill("textarea", "Yes."); await page.waitForTimeout(700); await set(limit); }],
        "answered elsewhere, an answer typed": [short, async () => { await page.fill("textarea", "Yes."); await page.waitForTimeout(700); await set({}); }],
        "finishes": [{}, () => set({ status: "succeeded", summary: "Counted 87 files in 12 folders; 3 could not be read and are listed in the report.", ...ends }, { doing: "Counted 87 files in 12 folders; 3 could not be read and are listed in the report." })],
        "fails": [{}, () => set({ status: "failed", error: { code: "budget-exceeded", message: "the run spent $2.10, past its $2.00 budget", retryable: false }, ...ends }, { doing: "the run spent $2.10, past its $2.00 budget" })],
        "paused elsewhere": [{}, () => set(paused)],
        "paused and resumed here": [{}, async () => { await page.click("main button:has-text('Pause')"); await page.waitForTimeout(1800); await page.click("main button:has-text('Resume')"); await page.waitForTimeout(1800); }],
        "preempted": [{}, () => set({ status: "paused", pauseReason: "preempted" })],
        "waits for its seat": [{}, () => set({ status: "queued", seat: "claude-sub" }, { waiting: { code: "seat-resting", seat: "claude-sub", until: new Date(Date.now() + 3600e3).toISOString() } })],
        "the stop question, then stopped elsewhere": [{}, async () => { await page.click("main button:has-text('Stop')"); await page.waitForTimeout(700); at = await stopAt(); await set({ status: "cancelled", summary: "stopped by the owner", ...ends }, { doing: "stopped by the owner" }); }],
        "the stop question, then it asks": [{}, async () => { await page.click("main button:has-text('Stop')"); await page.waitForTimeout(700); at = await stopAt(); await set(limit); }],
        "a pause refused": [{}, async () => { how.refuse = true; await page.click("main button:has-text('Pause')"); await page.waitForTimeout(1500); }],
        "the hub goes away and comes back": [limit, async () => { await abort(); await page.unroute("**/api/**"); await set(limit); }],
      };
      // Where Stop is (asking to stop may scroll to the question: from there on).
      const stopAt = () => page.evaluate(() => { const r = document.querySelector("[id^=run-][id$=-stop]")?.getBoundingClientRect(); return r ? `${Math.round(r.x)},${Math.round(r.y)}` : "gone"; });
      for (const [w, h] of [[390, 844], [375, 667], [1440, 900], [568, 320]]) {
        await page.setViewportSize({ width: w, height: h });
        for (const [name, [start, flow]] of Object.entries(cases)) {
          await show(start);
          await open(`#activity/${id}`);
          await page.evaluate(() => { window.__shifts = []; window.__events = []; });
          at = await stopAt();
          await flow();
          const now = await stopAt();
          const m = await page.evaluate(() => ({ cls: window.__shifts.reduce((a, b) => a + b, 0), inp: Math.max(0, ...window.__events) }));
          const ok = m.cls <= 0.1 && m.inp <= 200 && at === now && at !== "gone";
          if (!ok) result.activityFailures++;
          result.activity.push(`${ok ? "ok  " : "FAIL"} ${w}x${h} a run's page: ${name}: CLS ${m.cls.toFixed(4)}, INP ${Math.round(m.inp)}ms, Stop ${at === now ? "stays" : `moved ${at} -> ${now}`}`);
          await forget();
        }
      }
    }
    if (run(11)) {
      const FIRST = "First words of it.", LAST = "Last words of it.";
      const fill = (k) => "The worker compares the invoices in the folder with the statement. ".repeat(20).slice(0, k - 40);
      const text = { long: `${FIRST} ${fill(1024)} ${LAST}`, list: `${FIRST}\n${Array.from({ length: 12 }, (_, i) => `${i + 1}. file${i + 1}.txt`).join("\n")}\n${LAST}` };
      const type = (n) => page.fill("textarea", Array.from({ length: n }, (_, i) => `Line ${i + 1} of my answer to it`).join("\n"));
      const parked = (t) => ({ status: "parked", parkedQuestion: t });
      const ended = (t) => ({ status: "succeeded", summary: t, ...ends });
      const cases = {
        "asks": [short], "asks at its usage limit": [limit],
        "asks at length": [parked(text.long)], "asks with a list": [parked(text.list)],
        "asks at length, 1 line typed": [parked(text.long), {}, () => type(1)],
        "asks at length, 8 lines typed": [parked(text.long), {}, () => type(8)],
        "asks with a list, 5 lines typed": [parked(text.list), {}, () => type(5)],
        "asks something else at length, 5 lines typed": [short, {}, async () => { await type(5); await set(parked(text.long)); }],
        "answered elsewhere at length, 8 lines typed": [short, {}, async () => { await type(8); await set({}, { doing: text.long }); }],
        "finishes at length, 8 lines typed": [short, {}, async () => { await type(8); await set(ended(text.long), { doing: text.long }); }],
        "asks at length, 8 lines typed, refused": [parked(text.long), {}, async () => { await type(8); how.refuse = true; await page.click("button[aria-label=Send]"); await page.waitForTimeout(1200); }],
        "doing a lot": [{}, { doing: text.long }],
        "waits for its seat, doing a lot": [{ status: "queued" }, { doing: text.long, waiting: { code: "seat-unknown", machine: "dell", seat: "claude-sub" } }],
        "a pause refused, doing a lot": [{}, { doing: text.long }, async () => { how.refuse = true; await page.locator("main button:has-text('Pause')").click({ timeout: 3000 }); await page.waitForTimeout(1500); }],
        "the stop question, doing a lot": [{}, { doing: text.long }, async () => { await page.locator("main button:has-text('Stop')").click({ timeout: 3000 }); await page.waitForTimeout(400); }],
        "the stop question, then it finishes at length": [{}, {}, async () => { await page.locator("main button:has-text('Stop')").click(); await page.waitForTimeout(700); await set(ended(text.long), { doing: text.long }); }],
        "finishes at length": [{}, {}, () => set(ended(text.long), { doing: text.long })],
        "fails at length": [{}, {}, () => set({ status: "failed", error: { code: "internal", message: text.long, retryable: false }, ...ends }, { doing: text.long })],
        "a long goal, asks": [{ ...short, goal: `${FIRST} ${fill(1024)} ${LAST}` }],
        "a very long goal, asks at its usage limit": [{ ...limit, goal: `${FIRST} ${fill(1300).repeat(3)} ${LAST}` }],
        "a long goal, running": [{ goal: `${FIRST} ${fill(1024)} ${LAST}` }],
      };
      // Every place the page can be scrolled to: is each button whole there, and what a tap hits; is each line of text to be read?
      const look = () => page.evaluate(([FIRST, LAST]) => {
        const region = document.querySelector(".nova-page"), bad = [];
        const clear = (r, el) => {
          const p = region.getBoundingClientRect();
          if (r.top < p.top - 0.5 || r.bottom > p.bottom + 0.5) return false;
          return [[0.5, 0.5], [0.05, 0.1], [0.95, 0.9], [0.05, 0.9], [0.95, 0.1]].every(([x, y]) => el.contains(document.elementFromPoint(r.left + r.width * x, r.top + r.height * y)));
        };
        const was = region.scrollTop;
        const ever = (rect, el) => { for (let y = 0; ; y += 8) { region.scrollTop = y; if (clear(rect(), el)) return true; if (y > region.scrollHeight) return false; } };
        for (const [sel, name] of [["[id^=run-][id$=-stop]", "Stop"], ["[id^=run-][id$=-toggle]", "Pause"]]) {
          const el = region.querySelector(sel);
          if (el ? !ever(() => el.getBoundingClientRect(), el) : name === "Stop") bad.push(`${name} can't be reached`);
        }
        for (const el of region.querySelectorAll(".nova-notice button, .nova-confirm button")) if (!ever(() => el.getBoundingClientRect(), el)) bad.push(`${el.textContent} can't be reached`);
        const lines = (words) => {
          const out = [], w = document.createTreeWalker(region, NodeFilter.SHOW_TEXT);
          while (w.nextNode()) { const i = w.currentNode.data.indexOf(words); if (i >= 0) out.push([w.currentNode, i]); }
          return out;
        };
        const whole = [...lines(FIRST), ...lines(LAST)].length > 0;
        for (const words of whole ? [FIRST, LAST] : []) {
          const seen = lines(words).some(([n, i]) => { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + words.length); return ever(() => r.getClientRects()[0], n.parentElement); });
          if (!seen) bad.push(`"${words}" can't be read`);
        }
        region.scrollTop = was;
        if (region.clientHeight < 64) bad.push(`the page has ${region.clientHeight}px`);
        return bad;
      }, [FIRST, LAST]);
      // A page opened on a run that asks: its question, or the button to it, is in view.
      const asked = () => page.evaluate(() => {
        const p = document.querySelector(".nova-page").getBoundingClientRect();
        const within = (r) => r && r.top >= p.top - 0.5 && r.bottom <= p.bottom + 0.5;
        const q = document.querySelector("section[aria-label='It asks'] p");
        const line = q && (() => { const r = document.createRange(); r.selectNodeContents(q); return r.getClientRects()[0]; })();
        const b = [...document.querySelectorAll(".nova-page button")].find((x) => x.textContent === "Read the question");
        return within(line) ? "ok" : b && within(b.getBoundingClientRect()) ? "button" : "no";
      });
      for (const [w, h] of [...sizes, [390, 664], [375, 667], [390, 420], [360, 360]]) {
        await page.setViewportSize({ width: w, height: h });
        for (const [name, [start, view, flow]] of Object.entries(cases)) {
          await show(start, view);
          await open(`#activity/${id}`);
          const bad = [];
          try {
            const there = await page.evaluate(() => {
              const p = document.querySelector(".nova-page").getBoundingClientRect(), r = document.querySelector("[id^=run-][id$=-stop]")?.getBoundingClientRect();
              return r && r.top >= p.top - 0.5 && r.bottom <= p.bottom + 0.5;
            });
            if (!there) bad.push("Stop is not in view on opening");
            if (start.status === "parked") {
              const q = await asked();
              if (q === "no") bad.push("the question is not in view");
              if (q === "button") {
                await page.click("text=Read the question");
                await page.waitForTimeout(200);
                const top = await page.evaluate(() => { const p = document.querySelector(".nova-page").getBoundingClientRect(), r = document.querySelector("section[aria-label='It asks']").getBoundingClientRect(); return r.top >= p.top - 0.5 && r.top < p.bottom - 24; });
                if (!top) bad.push("Read the question does not show it");
                await page.evaluate(() => { document.querySelector(".nova-page").scrollTop = 0; });
              }
            }
            await flow?.();
            bad.push(...(await look()));
          } catch (e) {
            bad.push(String(e).split("\n")[0]);
          }
          if (bad.length > 0) result.activityFailures++;
          result.activity.push(`${bad.length === 0 ? "ok  " : "FAIL"} ${w}x${h} reach: ${name}${bad.length > 0 ? `: ${bad.join("; ")}` : ""}`);
          await forget();
        }
        // An action that failed, or may have: said in the header, whole, without scrolling or moving anything; and the way to why.
        for (const [action, start] of [["stop", {}], ["pause", {}], ["resume", paused]]) {
          for (const away of [false, true]) {
            await show(start, { doing: text.long });
            await open(`#activity/${id}`);
            const bad = [];
            try {
              how.lost = true;
              how.away = away;
              const at = () => page.evaluate(() => ["[id^=run-][id$=-stop]", ".nova-page"].map((q) => JSON.stringify(document.querySelector(q).getBoundingClientRect())).join());
              const before = await at();
              await page.locator(`main button:has-text('${action === "stop" ? "Stop" : action === "pause" ? "Pause" : "Resume"}')`).first().click();
              if (action === "stop") await page.click("text=Stop for good");
              await page.waitForTimeout(2000);
              if ((await at()) !== before) bad.push("something moved");
              bad.push(...(await page.evaluate((want) => {
                const el = document.querySelector(".nova-header h1 [role=status]"), h = el?.closest("h1"), r = h?.getBoundingClientRect();
                if (!el || !new RegExp(want, "i").test(el.textContent)) return [`the header says "${el?.textContent}"`];
                return [h.scrollWidth > h.clientWidth ? `"${el.textContent}" is cut short` : "", r.top < 0 || r.bottom > innerHeight || !h.contains(document.elementFromPoint(r.left + 4, r.top + r.height / 2)) ? "the header is not in view" : ""].filter(Boolean);
              }, away ? "not confirmed" : { stop: "not stopped", pause: "not paused", resume: "not resumed" }[action])));
              await page.locator(".nova-header button:has-text('Why')").click({ timeout: 2000 });
              await page.waitForTimeout(200);
              const why = await page.evaluate(() => { const p = document.querySelector(".nova-page").getBoundingClientRect(), n = [...document.querySelectorAll(".nova-page .nova-notice")].pop()?.getBoundingClientRect(); return n && n.top >= p.top - 0.5 && n.top < p.bottom - 16; });
              if (!why) bad.push("Why does not show why");
            } catch (e) {
              bad.push(String(e).split("\n")[0]);
            }
            if (bad.length > 0) result.activityFailures++;
            result.activity.push(`${bad.length === 0 ? "ok  " : "FAIL"} ${w}x${h} a ${action} ${away ? "not yet known" : "that failed"}${bad.length > 0 ? `: ${bad.join("; ")}` : ""}`);
            await forget();
          }
        }
      }
    }
    if (!chat) return result;
  }

  for (const theme of run(3) ? ["light", "dark"] : []) {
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

  const del = (id) => page.evaluate(async ([u, t]) => fetch(u, { method: "DELETE", headers: { authorization: `Bearer ${t}` } }), [`${base}api/sessions/${withMessages.id}/messages/${id}`, token]);
  for (const [w, h] of run(4) ? sizes : []) {
    for (const from of ["the bottom", "scrolled up"]) {
      await page.setViewportSize({ width: w, height: h });
      const before = new Set((await get(`${base}api/sessions/${withMessages.id}/messages`)).messages.map((m) => m.id));
      await page.goto(base + views.chat);
      await page.reload();
      await page.waitForTimeout(900);
      if (from === "scrolled up") {
        // The reader scrolls up to read, as a wheel or a swipe would.
        const list = page.locator(".nova-message-list");
        await list.hover();
        await page.mouse.wheel(0, -5000);
        await page.waitForTimeout(400);
      }
      const startGap = await page.evaluate(() => { const l = document.querySelector(".nova-message-list"); return Math.round(l.scrollHeight - l.clientHeight - l.scrollTop); });
      await page.fill("textarea[name=message]", `Follow check at ${w}x${h} from ${from}.`);
      await page.click("button[aria-label=Send]");
      await page.waitForTimeout(1200);
      const r = await page.evaluate(() => {
        const l = document.querySelector(".nova-message-list");
        const msgs = l.querySelectorAll(".nova-message");
        const last = msgs[msgs.length - 1];
        return { gap: Math.round(l.scrollHeight - l.clientHeight - l.scrollTop), below: Math.round(last.getBoundingClientRect().bottom - l.getBoundingClientRect().bottom), saved: last.textContent.includes("Saved · nothing answered") };
      });
      const scrolled = from === "the bottom" || startGap > 50;
      const ok = r.gap <= 2 && r.below <= 0 && r.saved && scrolled;
      result.follow.push(`${ok ? "ok  " : "FAIL"} ${w}x${h} from ${from}${from === "scrolled up" ? ` (${startGap}px above the bottom${scrolled ? "" : ": NOT SCROLLED UP"})` : ""}: ${r.gap}px from the bottom, last message ${r.below <= 0 ? "in view" : `${r.below}px under the list`}${r.saved ? ", marked Saved · nothing answered" : ", NOT the saved message"}`);
      for (const m of (await get(`${base}api/sessions/${withMessages.id}/messages`)).messages) if (!before.has(m.id)) await del(m.id);
    }
  }

  // ---- 5. The composer stays whole with every notice combination.
  const hubErr = (status, code, message) => ({ status, contentType: "application/json", body: JSON.stringify({ error: { code, message, retryable: false } }) });
  const refuseDelete = () =>
    page.route("**/api/sessions/*/messages/*", (r) => (r.request().method() === "DELETE" ? r.fulfill(hubErr(403, "permission-denied", "a user principal may not delete messages in this namespace")) : r.continue()));
  const deleteFirst = async () => {
    const first = page.locator("article.nova-message").first();
    await first.getByRole("button", { name: /^Delete your message/ }).click({ force: true });
    await first.getByRole("button", { name: /for good$/ }).click({ force: true });
    await page.waitForTimeout(400);
  };
  /** A draft of 12 lines: the field grows to its cap (200px or 30% of the main area). */
  const LONG = Array.from({ length: 12 }, (_, i) => `draft line ${i + 1}`).join("\n");
  const realSend = async (label, long = false) => {
    await page.fill("textarea[name=message]", long ? `Composer check: ${label}.\n${LONG}` : `Composer check: ${label}.`);
    await page.click("button[aria-label=Send]");
    await page.waitForTimeout(1000);
  };
  const goOffline = async () => {
    await page.route("**/api/**", (r) => r.abort());
    await page.route("**/health", (r) => r.abort());
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForTimeout(800);
  };
  const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  // The hub's own 409 words when this gate was written, the longest refusal a send gets: "Not sent — <these words>".
  const refuseSendLong = () =>
    page.route("**/api/sessions/*/messages", (r) =>
      r.request().method() === "POST"
        ? r.fulfill(hubErr(409, "conflict", "This session's seat, Qwen (local), ran on your own machines when the session recorded it and now runs in the cloud. Nova does not carry a conversation across that change, so nothing was sent. Your message is saved. Start a new session to go on."))
        : r.continue(),
    );
  const simulatedMoves = () =>
    page.route("**/api/sessions/*/messages", (r) => {
      if (r.request().method() !== "POST") return r.continue();
      const m = { id: "msg-simulated", sessionId: withMessages.id, role: "owner", text: "Composer check: every notice.", createdAt: new Date().toISOString() };
      const move = (from, to, reason) => ({ seatHidden: false, from, to, reason });
      return r.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body:
          sse("owner-message", { message: m }) +
          sse("seat-changed", move("claude-sub", "local-qwen", "Moved from Claude (subscription) to Qwen (local): Claude (subscription) hit its usage limit and is free again at 14:00. Qwen (local) is the cheapest available seat.")) +
          sse("seat-changed", move("local-qwen", "codex-sub", "Moved from Qwen (local) to Codex (subscription): Qwen (local) hit its usage limit. Codex (subscription) can take this session.")) +
          sse("error", { error: { code: "rate-limited", message: "Codex (subscription) hit its usage limit too. Your message is saved. No other seat can take this session right now.", retryable: false } }),
      });
    });
  const combos = {
    "not connected": async () => {},
    "not connected + delete refused": async () => { await refuseDelete(); await deleteFirst(); },
    "failure": async () => realSend("failure"),
    "failure + delete refused": async () => { await realSend("failure and a refused delete"); await refuseDelete(); await deleteFirst(); },
    "failure + offline": async () => { await realSend("failure then offline"); await goOffline(); },
    "delete refused + offline": async () => { await refuseDelete(); await deleteFirst(); await goOffline(); },
    "moves x2 + failure + delete refused + offline": async () => { await simulatedMoves(); await realSend("every notice"); await page.unroute("**/api/sessions/*/messages"); await refuseDelete(); await deleteFirst(); await goOffline(); },
    // Review 3 (B4): a status line under the field.
    "offline + Not confirmed": async () => { await goOffline(); await realSend("not confirmed"); },
    "failure + delete refused + offline + Not confirmed": async () => { await realSend("failure first"); await refuseDelete(); await deleteFirst(); await goOffline(); await realSend("then not confirmed"); },
    "Not sent (the hub's long refusal)": async () => { await refuseSendLong(); await realSend("refused"); },
    // The reviewer's case: a long draft kept in the field (at its cap) with the status line under it.
    "long draft + offline + Not confirmed": async () => { await goOffline(); await realSend("long draft, not confirmed", true); },
    "long draft + Not sent (the hub's long refusal)": async () => { await refuseSendLong(); await realSend("long draft, refused", true); },
  };
  for (const [w, h] of run(5) ? sizes : []) {
    await page.setViewportSize({ width: w, height: h });
    for (const [name, make] of Object.entries(combos)) {
      const before = new Set((await get(`${base}api/sessions/${withMessages.id}/messages`)).messages.map((m) => m.id));
      await page.goto(base + views.chat);
      await page.reload();
      await page.waitForTimeout(900);
      await make();
      const r = await page.evaluate(() => {
        const c = document.querySelector(".nova-composer");
        const f = c.querySelector("textarea");
        const field = c.querySelector(".nova-composer-field");
        const cr = c.getBoundingClientRect();
        const fr = f.getBoundingClientRect();
        const mid = fr.top + fr.height / 2;
        const points = [[fr.left + 4, mid], [fr.left + fr.width / 2, mid], [fr.right - 4, mid]];
        const hits = points.map(([x, y]) => { const el = document.elementFromPoint(x, y); return el === f || f.contains(el); });
        const minField = parseFloat(getComputedStyle(field).minHeight) || 0;
        // The status line and the hint: whole, inside the window, the element at their centre is them.
        const whole = (el) => {
          if (!el) return "none";
          if (getComputedStyle(el).display === "none") return "hidden";
          const r = el.getBoundingClientRect();
          if (r.top < 0 || r.bottom > innerHeight + 0.5 || r.left < 0 || r.right > innerWidth + 0.5) return "OUTSIDE";
          const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return at && (at === el || el.contains(at)) ? "whole" : "OBSCURED";
        };
        const status = whole(c.querySelector(".nova-composer-feedback"));
        const hint = whole(c.querySelector(".nova-composer-hint"));
        return {
          status,
          hint,
          notices: document.querySelectorAll(".nova-notice").length,
          squeezed: Math.round(c.scrollHeight - cr.height),
          fieldH: Math.round(field.getBoundingClientRect().height),
          minField: Math.round(minField),
          inside: fr.top >= 0 && fr.bottom <= innerHeight && fr.left >= 0 && fr.right <= innerWidth,
          hits,
        };
      });
      const wantsStatus = /Not (confirmed|sent)/.test(name);
      const statusOk = wantsStatus ? r.status === "whole" : r.status === "none";
      const hintOk = r.hint === "whole" || (r.hint === "hidden" && r.status === "whole");
      const ok = r.squeezed <= 1 && r.fieldH >= r.minField - 1 && r.inside && r.hits.every(Boolean) && statusOk && hintOk;
      if (!ok) result.composerFailures++;
      result.composer.push(`${ok ? "ok  " : "FAIL"} ${w}x${h} ${name}: ${r.notices} notices, field ${r.fieldH}px (min ${r.minField}), ${r.squeezed > 1 ? `SQUEEZED by ${r.squeezed}px` : "not squeezed"}, ${r.inside ? "inside the window" : "OUTSIDE the window"}, ${r.hits.every(Boolean) ? "unobscured" : `OBSCURED at ${r.hits.map((x) => (x ? "-" : "X")).join("")}`}, status line ${r.status}${statusOk ? "" : " (WRONG)"}, hint ${r.hint}${hintOk ? "" : " (WRONG)"}`);
      await page.unrouteAll({ behavior: "ignoreErrors" });
      for (const m of (await get(`${base}api/sessions/${withMessages.id}/messages`)).messages) if (!before.has(m.id)) await del(m.id);
    }
  }

  // ---- 6. Single line breaks show.
  const post = (text) => page.evaluate(async ([u, t, text]) => (await fetch(u, { method: "POST", headers: { authorization: `Bearer ${t}`, "content-type": "application/json" }, body: JSON.stringify({ text }) })).text(), [`${base}api/sessions/${withMessages.id}/messages`, token, text]);
  const LIST = "Line-break check:\n- one\n- two\n- three";
  const CODE = "Line-break check, code:\n\n    if (ready) {\n      start();\n    }";
  const beforeLines = new Set((await get(`${base}api/sessions/${withMessages.id}/messages`)).messages.map((m) => m.id));
  if (run(6)) {
    await post(LIST);
    await post(CODE);
  }
  for (const [w, h] of run(6) ? [[1440, 900], [390, 844]] : []) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(base + views.chat);
    await page.reload();
    await page.waitForTimeout(900);
    const r = await page.evaluate(() => {
      const ps = [...document.querySelectorAll(".nova-message-body > p")];
      const lines = (p) => { const lh = parseFloat(getComputedStyle(p).lineHeight); return Math.round(p.getBoundingClientRect().height / lh); };
      const list = ps.find((p) => p.textContent.startsWith("Line-break check:\n"));
      const code = ps.find((p) => p.textContent.startsWith("    if (ready)"));
      return { list: list ? lines(list) : 0, code: code ? lines(code) : 0, indent: code ? code.innerText.split("\n")[1]?.match(/^ */)[0].length : -1 };
    });
    const ok = r.list >= 4 && r.code >= 3 && r.indent === 6;
    result.lineBreaks.push(`${ok ? "ok  " : "FAIL"} ${w}x${h}: list ${r.list} lines (4 written), code ${r.code} lines (3 written), second code line indented ${r.indent} spaces (6 written)`);
  }
  for (const m of (await get(`${base}api/sessions/${withMessages.id}/messages`)).messages) if (!beforeLines.has(m.id)) await del(m.id);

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

  // ---- 7. Start a session keeps its room.
  for (const [w, h] of run(7) ? [[844, 390], [667, 375], [568, 320]] : []) {
    await page.setViewportSize({ width: w, height: h });
    const room = () => page.evaluate(() => document.querySelector(".nova-page").clientHeight);
    await page.goto(base + views.new);
    await page.reload();
    await page.waitForTimeout(900);
    const before = await room();
    const long = `No model seat is connected yet, so nothing can answer. ${["Claude (subscription)", "Codex (subscription)", "Qwen (local)"].map((s) => `${s}: it is not connected: no paired machine named beelink offers it.`).join(" ")}`;
    await page.route(/api\/seats\?/, (r) => r.fulfill(hubErr(503, "unavailable", long)));
    await page.fill("input[name=namespace]", "personal/gates");
    await page.waitForTimeout(900);
    const after = await room();
    const n = await page.evaluate(() => {
      const notice = document.querySelector('.nova-notice[data-tone="critical"]');
      const p = document.querySelector(".nova-page").getBoundingClientRect();
      const r = notice?.getBoundingClientRect();
      return { inside: Boolean(notice?.closest(".nova-page")), inView: Boolean(r && r.bottom > p.top && r.top < p.bottom), height: r ? Math.round(r.height) : 0 };
    });
    await page.unrouteAll({ behavior: "ignoreErrors" });
    result.newSession.push(`${after === before && n.inside && n.inView ? "ok  " : "FAIL"} ${w}x${h}: the form has ${after}px (${before}px without the notice), notice ${n.height}px, ${n.inside ? "inside the scroll region" : "OUTSIDE the scroll region"}, ${n.inView ? "in view" : "NOT IN VIEW"}`);
  }

  // ---- 12. Formatted replies.
  const message = (i, role, text, extra = {}) => ({ id: `msg-gate-${i}`, sessionId: withMessages.id, role, text, createdAt: new Date(Date.now() - 3600000 + i * 1000).toISOString(), ...extra });
  const HOSTILE = [
    "# Title <img src=https://gate-evil.test/1.png onerror=\"document.title='broken'\">",
    "<script>document.title='broken'</script><iframe src=https://gate-evil.test/2></iframe><style>@import 'https://gate-evil.test/3'</style>",
    "![a](https://gate-evil.test/4.png) [![b](https://gate-evil.test/5.svg)](https://gate-evil.test/6) ![c][d] [e](javascript:document.title='broken') https://gate-evil.test/7",
    "[d]: https://gate-evil.test/8.png",
    `A ${"longword".repeat(80)}`,
  ].join("\n\n");
  const WIDE = `## A plan\n\nFirst **this**, then \`that\`:\n\n1. one\n2. two\n\n\`\`\`sh\n${"restic backup --tag nova ".repeat(12)}\n\`\`\`\n\n|${" Column heading |".repeat(9)}\n|${"--|".repeat(9)}\n|${" a value |".repeat(9)}\n\n> Quoted, with a [link](https://example.com/).`;
  // Links amid right-to-left text, neighbours, lists, tables and wrapping; look-alike letters; a fake
  // "(bank.com)" typed after a link, in and out of a quote: each link's own site chip is drawn inside it.
  const RLM = "\u200f";
  const BIDI = [
    `${RLM}[Bank](https://bank.gate.test) [Sign in](https://evil.gate.test/login)${RLM}`,
    "שלום [Bank](https://bank.gate.test) [Sign in](https://evil.gate.test/login) שלום",
    "مرحبا ١٢٣ [Bank](https://bank.gate.test) ٤٥٦ [Sign in](https://evil.gate.test/login) ٧٨٩",
    "שלום [A](https://a.gate.test) [B](https://b.gate.test) [C](https://c.gate.test) שלום ![logo](https://bank.gate.test/l.png) https://evil.gate.test/%41",
    `- ${"שלום ".repeat(5)}[Bank of the very long name](https://bank.gate.test) ${"שלום ".repeat(3)}[Sign in to your account](https://evil.gate.test/login) שלום`,
    `| a | b |\n|--|--|\n| שלום [Bank](https://bank.gate.test) [Sign in](https://evil.gate.test/login) | ${RLM}[X](https://x.gate.test) [paypaI.com](https://paypai.gate.test/login) |`,
    "| Bank | Link | Note |\n|--|--|--|\n| Bank | [Bank login page for your account here please](https://evil.gate.test) | A note that is plain text and long enough to want room of its own. |",
    `| Where | Why |\n|--|--|\n| https://accounts.bank.gate.test.secure-login-evil.gate.test/a/very/long/path/that/goes/on/${"and-on/".repeat(8)} | [the docs](https://docs.gate.test/${"x".repeat(80)}), then more. |`,
    "See [the manual](https://docs.gate.test/x). And https://accounts.bank.gate.test.secure-login-evil.gate.test/login, then \u0338[Bank](https://bank.gate.test)\u20dd\u0489 ok.",
    "[paypaI.com](https://paypai.gate.test/login) https://paypaI.gate.test/login [lI1.com](https://li1.gate.test/) [Sign in](https://google.com.evil.gate.test/login)",
    "[evil.example](https://evil.gate.test/) (bank.gate.test) `bank.gate.test`",
    "> [evil.example](https://evil.gate.test/) (bank.gate.test) `bank.gate.test`",
    // Combining marks with no letter, and many on one: drawn as a few.
    `${"\u0301".repeat(300)} and a${"\u0301".repeat(300)} and [Bank](https://bank.gate.test)${"\u0489".repeat(300)}`,
    "\u0301\u0489\u20dd\u0338".repeat(80),
    // A link in a column name, and inline code in a link's words.
    "| [Head](https://evil.gate.test/h) | b | c | d |\n|--|--|--|--|\n| [x](https://bank.gate.test) | 2 | 3 | 4 |",
    "[Sign in `bank.gate.test`](https://evil.gate.test/) [Next](https://next.gate.test)",
  ].join("\n\n");
  // Tables with links, made rather than picked: 2 to 24 columns, links in the first, a middle and the last
  // column, with long words and short.
  const TABLES = [];
  for (let n = 2; n <= 24; n++) {
    for (const long of [true, false]) {
      const mid = Math.floor(n / 2);
      const cell = (i) =>
        i === 0 || i === mid || i === n - 1
          ? long
            ? `[Bank login page for your account here please](https://accounts.secure-login-${n}-${i}.gate.test/login)`
            : `[Go](https://g${i}.gate.test)`
          : long
            ? "A note that is plain text and long enough to want room of its own."
            : "x";
      TABLES.push(`|${Array.from({ length: n }, (_, i) => ` ${long ? `Column heading ${i + 1}` : `C${i + 1}`} |`).join("")}\n|${"--|".repeat(n)}\n|${Array.from({ length: n }, (_, i) => ` ${cell(i)} |`).join("")}`);
    }
  }
  for (const [w, h] of run(12) ? [[320, 640], [390, 844], [667, 375], [1280, 800], [1440, 900]] : []) {
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width: w, height: h });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      const list = [message(1, "owner", "**Show** me"), message(2, "agent", HOSTILE, { inReplyTo: "msg-gate-1" }), message(3, "owner", "And the plan?"), message(4, "agent", WIDE, { inReplyTo: "msg-gate-3" }), message(5, "owner", "And in Hebrew?"), message(6, "agent", BIDI, { inReplyTo: "msg-gate-5" }), message(7, "owner", "And as tables?"), message(8, "agent", TABLES.join("\n\n"), { inReplyTo: "msg-gate-7" })];
      await page.route("**/api/sessions/*/messages", (r) => (r.request().method() === "GET" ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ messages: list }) }) : r.continue()));
      const asked = [];
      const watch = (r) => new URL(r.url()).origin !== new URL(base).origin && !r.url().startsWith("data:") && asked.push(r.url());
      page.on("request", watch);
      await page.goto(base + views.chat);
      await page.reload();
      await page.waitForTimeout(1200);
      const c = await lowestContrast();
      const r = await page.evaluate(() => {
        const l = document.querySelector(".nova-message-list");
        const inner = [...document.querySelectorAll(".nova-reply-code pre, .nova-reply-table")];
        return {
          sideways: document.documentElement.scrollWidth - innerWidth + (l.scrollWidth - l.clientWidth),
          // Every scroll container on the page, the message list included: only a reply's code and tables (and a text field) may scroll sideways.
          scrollers: [...document.querySelectorAll("*")]
            .filter((e) => /auto|scroll/.test(getComputedStyle(e).overflowX) && e.scrollWidth > e.clientWidth + 1 && !e.matches(".nova-reply-code pre, .nova-reply-table, textarea"))
            .map((e) => `${e.className || e.tagName.toLowerCase()} ${e.scrollWidth}/${e.clientWidth}`),
          wide: inner.filter((e) => e.scrollWidth > e.clientWidth).length,
          past: inner.some((e) => e.getBoundingClientRect().right > innerWidth),
          odd: l.querySelectorAll("img, script, iframe, style, object, embed, a:not([href^='http']), .nova-reply svg:not(.nova-reply-site svg)").length,
          strong: l.querySelectorAll(".nova-reply strong").length,
          title: document.title,
          // Every link has its own site, as the browser opens it, in one chip drawn inside the link's own boxes.
          misplaced: [...l.querySelectorAll(".nova-reply a")].flatMap((a) => {
            const chips = a.querySelectorAll(".nova-reply-site");
            const site = new URL(a.href).host;
            if (chips.length !== 1 || chips[0].textContent !== site) return [`${site}: ${chips.length} chips "${chips[0]?.textContent ?? ""}"`];
            const boxes = [...a.getClientRects()];
            // Within one of the link's boxes from side to side, and on its line (a chip broken after a dot, as in a narrow table cell, is taller than the line).
            const inside = [...chips[0].getClientRects()].every((c) => boxes.some((b) => c.left >= b.left - 1 && c.right <= b.right + 1 && c.top < b.bottom && c.bottom > b.top));
            return inside ? [] : [`${site}: chip outside its link`];
          }),
          // On each line: right after a link's words comes its own chip or nothing, and right before a chip, its own words or nothing of another link.
          beside: (() => {
            const items = [...l.querySelectorAll(".nova-reply a")].flatMap((a, i) => [
              ...[...a.querySelector(":scope > bdi").getClientRects()].map((r, k, all) => ({ i, r, kind: k === all.length - 1 ? "end" : "words", cell: a.closest("td, th") })),
              ...[...a.querySelectorAll(".nova-reply-site")].flatMap((c) => [...c.getClientRects()].slice(0, 1).map((r) => ({ i, r, kind: "chip", cell: a.closest("td, th") }))),
            ]);
            // On one line and in one table cell, if in a table: another column is not beside.
            const sameLine = (x, y) => x.r.top < y.r.bottom && x.r.bottom > y.r.top && x.cell === y.cell;
            const site = (i) => new URL(l.querySelectorAll(".nova-reply a")[i].href).host;
            return items.flatMap((x) => {
              if (x.kind === "end") {
                const next = items.filter((y) => y !== x && sameLine(x, y) && y.r.left >= x.r.right - 1).sort((p, q) => p.r.left - q.r.left)[0];
                return next && !(next.kind === "chip" && next.i === x.i) ? [`after the words of ${site(x.i)}: ${next.kind} of ${site(next.i)}`] : [];
              }
              if (x.kind === "chip") {
                const before = items.filter((y) => y !== x && sameLine(x, y) && y.r.right <= x.r.left + 1).sort((p, q) => q.r.right - p.r.right)[0];
                return before && before.i !== x.i && before.kind !== "chip" ? [`before the chip of ${site(x.i)}: words of ${site(before.i)}`] : [];
              }
              return [];
            });
          })(),
          // Nothing else in a reply looks like a chip: no other fill of its colour, no other drawing.
          lookalikes: (() => {
            const chip = l.querySelector(".nova-reply-site");
            if (!chip) return ["no chip at all"];
            const fill = getComputedStyle(chip).backgroundColor;
            return [...l.querySelectorAll(".nova-reply *")].filter((e) => !e.closest(".nova-reply-site") && (getComputedStyle(e).backgroundColor === fill || e.tagName.toLowerCase() === "svg")).map((e) => `${e.tagName.toLowerCase()} "${e.textContent.slice(0, 30)}"`);
          })(),
          links: l.querySelectorAll(".nova-reply a").length,
          // In a table with links, no cell is too narrow to read (no column of letters one under another).
          narrow: [...l.querySelectorAll(".nova-reply-table[data-links] :is(th, td)")]
            // On screen: not the column names a stacked table keeps for screen readers only (a 1px clipped box).
            .filter((c) => c.getClientRects().length > 0 && !c.closest("thead[style], [data-stacked] thead"))
            .map((c) => {
              const s = getComputedStyle(c);
              return { c, inner: c.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight) };
            })
            .filter((x) => x.inner < 6 * parseFloat(getComputedStyle(document.documentElement).fontSize))
            .map((x) => `"${x.c.textContent.slice(0, 20)}" ${Math.round(x.inner)}px in ${x.c.closest("tr").children.length} columns`),
          // Nothing that Tab reaches is in a box too small to see (clipped, 1px) or one that is not shown.
          hiddenFocus: [...document.querySelectorAll("a[href], button, input, textarea, select, [tabindex]")]
            .filter((e) => e.tabIndex >= 0 && !e.disabled && e.getClientRects().length > 0)
            .filter((e) => {
              for (let x = e; x && x !== document.body; x = x.parentElement) {
                const st = getComputedStyle(x);
                const b = x.getBoundingClientRect();
                if (st.visibility === "hidden" || ((st.clipPath !== "none" || st.overflow !== "visible") && (b.width < 2 || b.height < 2))) return true;
              }
              return false;
            })
            .map((e) => `${e.tagName.toLowerCase()} "${(e.getAttribute("aria-label") ?? e.textContent).slice(0, 30)}"`),
          // No control's tap area (its own box) is over any part of a link.
          tapped: (() => {
            const links = [...l.querySelectorAll(".nova-reply a")].flatMap((a) => [...a.getClientRects()].map((r) => ({ a, r })));
            return [...l.querySelectorAll("button, [role=button]")].flatMap((b) => {
              const t = b.getBoundingClientRect();
              if (t.width === 0) return [];
              const hit = links.find(({ r }) => r.left < t.right - 0.5 && r.right > t.left + 0.5 && r.top < t.bottom - 0.5 && r.bottom > t.top + 0.5);
              return hit ? [`${b.getAttribute("aria-label") ?? b.textContent} ${Math.round(t.top)}-${Math.round(t.bottom)} over ${new URL(hit.a.href).host} ${Math.round(hit.r.top)}-${Math.round(hit.r.bottom)}`] : [];
            });
          })(),
          // Every link, inside everything that clips it (any overflow but visible, and the window), and in every
          // reply scroller (tables, code) at every sideways position: when any of its words are in view
          // across, its whole site chip is too.
          cut: (() => {
            const out = [];
            let looked = 0;
            const look = (as) => {
              for (const a of as) {
                let left = 0;
                let right = innerWidth;
                for (let e = a.parentElement; e && e !== document.documentElement; e = e.parentElement) {
                  const st = getComputedStyle(e);
                  if (st.overflowX === "visible" && st.overflowY === "visible") continue;
                  const b = e.getBoundingClientRect();
                  left = Math.max(left, b.left + e.clientLeft);
                  right = Math.min(right, b.left + e.clientLeft + e.clientWidth);
                }
                const words = [...a.querySelector(":scope > bdi").getClientRects()].some((r) => r.width > 0 && r.right > left + 0.5 && r.left < right - 0.5);
                const chip = a.querySelector(".nova-reply-site").getBoundingClientRect();
                looked++;
                if (words && (chip.left < left - 0.5 || chip.right > right + 0.5)) out.push(`${new URL(a.href).host} at ${looked}: chip ${Math.round(chip.left)}-${Math.round(chip.right)} outside ${Math.round(left)}-${Math.round(right)}`);
              }
            };
            look([...l.querySelectorAll(".nova-reply a")]);
            for (const box of l.querySelectorAll(".nova-reply-table, .nova-reply-code pre")) {
              const as = [...box.querySelectorAll("a")];
              const max = box.scrollWidth - box.clientWidth;
              if (as.length === 0 || max <= 0) continue;
              const was = box.scrollLeft;
              for (let x = 0; ; x = Math.min(max, x + 4)) {
                box.scrollLeft = x;
                look(as);
                if (x >= max) break;
              }
              box.scrollLeft = was;
            }
            return { looked, out: [...new Set(out.map((o) => o.replace(/ at \d+.*/, "")))].map((host) => out.find((o) => o.startsWith(`${host} `))) };
          })(),
        };
      });
      page.off("request", watch);
      await page.unrouteAll({ behavior: "ignoreErrors" });
      const ok = r.sideways <= 0 && r.scrollers.length === 0 && !r.past && r.wide >= (w < 1000 ? 2 : 1) && r.odd === 0 && r.strong === 1 && r.title === "Nova" && asked.length === 0 && c.ratio >= 4.5 && r.misplaced.length === 0 && r.cut.out.length === 0 && r.cut.looked > 0 && r.narrow.length === 0 && r.tapped.length === 0 && r.hiddenFocus.length === 0 && r.beside.length === 0 && r.lookalikes.length === 0 && r.links >= 30;
      result.replies.push(`${ok ? "ok  " : "FAIL"} ${theme} ${w}x${h}: sideways ${r.sideways}px, ${r.wide} scrolling inside themselves, ${r.odd} odd elements, asked elsewhere [${asked.join(", ")}], title "${r.title}", lowest contrast ${c.ratio.toFixed(2)}:1 ("${c.text}"), ${r.scrollers.length ? `SCROLLING SIDEWAYS: ${r.scrollers.join(", ")}; ` : ""}${r.links} links each with its own site chip inside it, ${r.cut.looked} looks at links (tables scrolled)${r.cut.out.length ? `; CHIP OUT OF VIEW: ${r.cut.out.slice(0, 6).join(", ")}${r.cut.out.length > 6 ? ` and ${r.cut.out.length - 6} more` : ""}` : ""}${r.narrow.length ? `; CELLS TOO NARROW: ${r.narrow.length}, e.g. ${r.narrow.slice(0, 3).join(", ")}` : ""}${r.tapped.length ? `; TAP AREA OVER A LINK: ${r.tapped.join(", ")}` : ""}${r.hiddenFocus.length ? `; REACHED BY TAB BUT NOT SEEN: ${r.hiddenFocus.join(", ")}` : ""}${r.misplaced.length ? `; MISPLACED: ${r.misplaced.join(", ")}` : ""}${r.beside.length ? `; BESIDE THE WRONG LINK: ${r.beside.join(", ")}` : ""}${r.lookalikes.length ? `; LOOKS LIKE A CHIP: ${r.lookalikes.join(", ")}` : ""}`);
    }
  }
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });

  // ---- 13. Stop.
  if (run(13)) {
    const s13 = await page.context().newPage();
    await s13.addInitScript(
      ([token, sid]) => {
        sessionStorage.setItem("nova-hub-token", token);
        const real = window.fetch.bind(window);
        const g = (window.__gate = { posts: 0, stops: 0, events: {}, block: sessionStorage.getItem("gate-block") === "1" });
        new PerformanceObserver((l) => {
          for (const e of l.getEntries()) if (e.interactionId) g.events[e.interactionId] = Math.max(g.events[e.interactionId] ?? 0, e.duration);
        }).observe({ type: "event", buffered: true, durationThreshold: 16 });
        const at = (i) => new Date(Date.now() - 7200000 + i * 1000).toISOString();
        const list = [];
        for (let i = 0; i < 750; i++) {
          list.push({ id: `o${i}`, sessionId: sid, role: "owner", text: `Question ${i}`, createdAt: at(2 * i) });
          list.push({ id: `a${i}`, sessionId: sid, role: "agent", inReplyTo: `o${i}`, text: `Answer **${i}**\n\n- one\n- two\n\n| a | b |\n|--|--|\n| 1 | 2 |`, createdAt: at(2 * i + 1) });
        }
        const json = (b) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
        const piece = "Some **words** and `code` in a sentence of the reply.\n\n- one thing\n- another\n\n```sh\nrestic backup\n```\n\n";
        window.fetch = async (url, init = {}) => {
          const path = String(url);
          if (/\/api\/seats/.test(path)) {
            const b = await (await real(url, init)).json();
            return json({ ...b, seats: b.seats.map((x) => ({ ...x, connected: true, availability: { state: "available" } })) });
          }
          if (/\/stop$/.test(path)) {
            g.stops++;
            await new Promise((r) => setTimeout(r, 300));
            g.end();
            return json({ state: "stopped" });
          }
          if (!/\/messages$/.test(path)) return real(url, init);
          if ((init.method ?? "GET") === "GET") return json({ messages: list });
          g.posts++;
          const own = { id: `sent${g.posts}`, sessionId: sid, role: "owner", text: JSON.parse(init.body).text, sendId: JSON.parse(init.body).sendId, createdAt: new Date().toISOString() };
          list.push(own);
          const enc = new TextEncoder();
          return new Response(
            new ReadableStream({
              start(c) {
                const say = (e, d) => c.enqueue(enc.encode(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`));
                say("owner-message", { message: own });
                let n = 0;
                const timer = setInterval(() => {
                  // First a lot at once (a reply already long), then as a fast model writes.
                  // "block": one list growing by about 1,000 characters a second, from 9 KB to 60 KB.
                  if (g.block) say("text", { text: n++ === 0 ? "- item 0: the backup ran\n".repeat(360) : `- item ${n}: ran\n` });
                  else say("text", { text: n++ === 0 ? piece.repeat(500) : piece.slice((n * 8) % piece.length, ((n * 8) % piece.length) + 8) });
                }, 10);
                g.end = () => {
                  clearInterval(timer);
                  own.reply = { state: "stopped" };
                  say("error", { error: { code: "unavailable", message: "Stopped.", retryable: true }, stopped: true });
                  c.close();
                };
              },
            }),
            { status: 200 },
          );
        };
      },
      [token, withMessages.id],
    );
    for (const [w, h, block] of [[390, 844], [320, 640], [667, 375], [1440, 900], [1280, 800, true], [390, 844, true]]) {
      await s13.setViewportSize({ width: w, height: h });
      await s13.goto("about:blank");
      await s13.goto(base);
      await s13.evaluate((b) => sessionStorage.setItem("gate-block", b ? "1" : "0"), Boolean(block));
      await s13.goto(base + views.chat);
      await s13.locator(".nova-message").nth(1499).waitFor();
      await s13.waitForTimeout(800);
      const box = (name) => s13.getByRole("button", { name }).boundingBox();
      await s13.fill("textarea[name=message]", "Go on");
      const before = await box("Send");
      await s13.getByRole("button", { name: "Send" }).dblclick();
      await s13.waitForTimeout(1500);
      const during = await box("Send");
      const stop = await box("Stop the reply");
      const early = await s13.evaluate(() => ({ posts: window.__gate.posts, stops: window.__gate.stops }));
      await s13.evaluate(() => (window.__gate.events = {}));
      await s13.click("textarea[name=message]");
      // A long list streaming in: typing for 10 s of it.
      await s13.keyboard.type(block ? "my next message ".repeat(9).trim() : "my next message", { delay: 60 });
      await s13.getByRole("button", { name: "Stop the reply" }).dblclick();
      await s13.waitForTimeout(1500);
      const r = await s13.evaluate(() => ({ stops: window.__gate.stops, inp: Math.max(0, ...Object.values(window.__gate.events)), draft: document.querySelector("textarea[name=message]").value, said: document.body.innerText.includes("Stopped · not saved, gone on reload"), left: document.querySelectorAll('button[aria-label^="Stop"]').length }));
      const after = await box("Send");
      const still = [during, after].every((b) => b && b.x === before.x && b.y === before.y);
      const whole = stop && stop.x >= 0 && stop.x + stop.width <= before.x && stop.y + stop.height <= h && (w > 700 || (stop.width >= 44 && stop.height >= 44));
      const ok = early.posts === 1 && early.stops === 0 && r.stops === 1 && still && whole && r.inp <= 200 && r.draft === (block ? "my next message ".repeat(9).trim() : "my next message") && r.said && r.left === 0;
      result.stop.push(`${ok ? "ok  " : "FAIL"} ${w}x${h}${block ? ", one long list streaming" : ""}: ${early.posts} sent and ${early.stops} stopped by a double click on Send, Send ${still ? "stays" : "MOVES"}, Stop ${stop ? `${Math.round(stop.width)}x${Math.round(stop.height)}${whole ? "" : " NOT WHOLE"}` : "MISSING"}, ${r.stops} stop asked by a double click, INP ${Math.round(r.inp)}ms, draft "${r.draft}", ${r.said ? "said" : "NOT SAID"}`);
    }
    await s13.close();

    // A long list from the hub itself, over its own stream (SSE), at desktop size: typing while it comes in. Three
    // runs, each must be within INP 200ms; and first, typing with nothing coming in must be too (a browser that shows
    // typing only with other changes, as headless Chromium does, cannot measure this: run it in a headed browser).
    if (!opts.fakeCli) result.stop.push("SKIP 1280x800, a long list from the hub: its seats must run the test fixture's fake CLI (opts.fakeCli)");
    else {
      const real = await page.context().newPage();
      await real.setViewportSize({ width: 1280, height: 800 });
      await real.addInitScript((t) => {
        sessionStorage.setItem("nova-hub-token", t);
        window.__inp = {};
        new PerformanceObserver((l) => {
          for (const e of l.getEntries()) if (e.interactionId) window.__inp[e.interactionId] = Math.max(window.__inp[e.interactionId] ?? 0, e.duration);
        }).observe({ type: "event", buffered: true, durationThreshold: 16 });
      }, token);
      const field = "textarea[name=message]";
      const typed = async () => {
        await real.evaluate(() => (window.__inp = {}));
        await real.click(field);
        await real.keyboard.type("my next message ".repeat(9).trim(), { delay: 60 });
        const inp = await real.evaluate(() => Math.max(0, ...Object.values(window.__inp)));
        await real.fill(field, "");
        return Math.round(inp);
      };
      await real.goto(base + `#session/${other.id}`);
      await real.locator(field).waitFor();
      await real.waitForTimeout(1000);
      const idle = await typed();
      const runs = [];
      const ask = "[[list:1500]] [[slow:48000]] List the backups";
      for (let k = 0; k < 3; k++) {
        await real.fill(field, ask);
        await real.getByRole("button", { name: "Send" }).click();
        await real.waitForTimeout(8000);
        const inp = await typed();
        const items = await real.locator(".nova-message").last().locator("li").count();
        runs.push({ inp, items });
        await real.getByRole("button", { name: "Stop the reply" }).click();
        await real.getByRole("button", { name: "Stop the reply" }).waitFor({ state: "detached", timeout: 10000 }).catch(() => {});
        await real.waitForTimeout(1000);
      }
      await real.close();
      for (const m of (await get(`${base}api/sessions/${other.id}/messages`)).messages.filter((m) => m.text === ask)) {
        await page.evaluate(async ([u, t]) => fetch(u, { method: "DELETE", headers: { authorization: `Bearer ${t}` } }), [`${base}api/sessions/${other.id}/messages/${m.id}`, token]);
      }
      const ok = idle <= 200 && runs.every((r) => r.inp <= 200 && r.items >= 200);
      result.stop.push(`${ok ? "ok  " : "FAIL"} 1280x800, a long list from the hub (1500 items at about 1,500 characters a second, real SSE), typing for 9 s of it, 3 runs: INP ${runs.map((r) => `${r.inp}ms (${r.items} items in)`).join(", ")}; typing alone INP ${idle}ms${idle > 200 ? " (THIS BROWSER SHOWS TYPING ONLY WITH OTHER CHANGES: run it headed)" : ""}`);
    }
  }

  if (!run(2)) {
    for (const m of (await get(`${base}api/sessions/${withMessages.id}/messages`)).messages) if (!initial.has(m.id)) await del(m.id);
    return result;
  }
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
