// Screenshot matrix for design review. Run through the Playwright MCP
// (browser_run_code_unsafe with filename=<this file>) while the gallery dev
// server runs: npm run gallery -w @nova/design-system
async (page) => {
  const base = "http://127.0.0.1:5199/";
  const out = "/home/jeremy/workspace/nova/.worktrees/p1-9-activity/packages/design-system/screenshots";
  const devices = [["phone", 390, 844], ["desktop", 1440, 900]];
  const themes = ["light", "dark"];
  const written = [];
  const shoot = async (query, path) => {
    await page.goto(`${base}?${query}`);
    await page.waitForLoadState("networkidle");
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${out}/${path}` });
    written.push(path);
  };
  for (const [device, width, height] of devices) {
    await page.setViewportSize({ width, height });
    for (const theme of themes) {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      for (const screen of ["chat", "home"]) {
        await shoot(`screen=${screen}`, `graphite/${screen}-${device}-${theme}.png`);
      }
      await shoot("screen=sessions", `graphite/sessions-${device}-${theme}.png`);
      // BackLink, Field (hint, error, password), Form, Choices (one unavailable) and Facts.
      // ActivityList, ConfirmBar, Prose, Actions and the navigation badge.
      await shoot("screen=activity", `graphite/activity-${device}-${theme}.png`);
      await shoot("screen=parts", `graphite/parts-${device}-${theme}.png`);
      await page.evaluate(() => {
        const p = document.querySelector(".nova-page");
        if (p) p.scrollTop = p.scrollHeight;
      });
      await page.screenshot({ path: `${out}/graphite/parts-end-${device}-${theme}.png` });
      written.push(`graphite/parts-end-${device}-${theme}.png`);
      for (const screen of ["chat", "sessions", "home"]) {
        for (const state of ["loading", "empty", "error", "hub-offline", "service-down"]) {
          await shoot(`screen=${screen}&state=${state}`, `states/${screen}-${state}-${device}-${theme}.png`);
        }
      }
    }
  }
  // The composer after a refused send: the text stays, with a "Not sent" line.
  for (const [device, width, height] of devices) {
    await page.setViewportSize({ width, height });
    for (const theme of themes) {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.goto(`${base}?screen=chat`);
      await page.waitForLoadState("networkidle");
      await page.click(".nova-composer textarea");
      await page.keyboard.type("Merge #3 once Codex approves.");
      await page.keyboard.press("Enter");
      await page.waitForSelector(".nova-composer-feedback");
      await page.screenshot({ path: `${out}/states/chat-not-sent-${device}-${theme}.png` });
      written.push(`states/chat-not-sent-${device}-${theme}.png`);
    }
  }

  // Review 3: scrolled up while a reply arrives: "Jump to latest" at the conversation's foot.
  // The gallery's conversation fits a 1440x900 window, so the desktop shot is 1440x600 (it must scroll).
  for (const [device, width, height] of [["phone", 390, 844], ["desktop600", 1440, 600]]) {
    await page.setViewportSize({ width, height });
    for (const theme of themes) {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.goto(`${base}?screen=chat&incoming=1`);
      await page.waitForLoadState("networkidle");
      await page.locator(".nova-message-list").hover();
      await page.mouse.wheel(0, -5000);
      await page.waitForSelector(".nova-jump-latest button");
      await page.screenshot({ path: `${out}/states/chat-jump-latest-${device}-${theme}.png` });
      written.push(`states/chat-jump-latest-${device}-${theme}.png`);
    }
  }

  // Hub offline: a send is queued on this device (the field clears, the note says where it waits).
  for (const [device, width, height] of devices) {
    await page.setViewportSize({ width, height });
    for (const theme of themes) {
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.goto(`${base}?screen=chat&state=hub-offline`);
      await page.waitForLoadState("networkidle");
      await page.click(".nova-composer textarea");
      await page.keyboard.type("Merge #3 once Codex approves.");
      await page.keyboard.press("Enter");
      await page.waitForSelector(".nova-composer-feedback");
      await page.screenshot({ path: `${out}/states/chat-queued-${device}-${theme}.png` });
      written.push(`states/chat-queued-${device}-${theme}.png`);
    }
  }

  // Short windows: a state page with a notice scrolls as one region (shown
  // scrolled to the end, so the action is visible), and a 30-line draft on a
  // short phone keeps the conversation and the hint in view.
  for (const theme of themes) {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    for (const [w, h] of [[844, 390], [1024, 360]]) {
      await page.setViewportSize({ width: w, height: h });
      for (const state of ["hub-offline", "service-down"]) {
        await page.goto(`${base}?screen=home&state=${state}`);
        await page.waitForLoadState("networkidle");
        await page.evaluate(() => {
          const s = document.querySelector(".nova-state");
          if (s) s.scrollTop = s.scrollHeight;
        });
        const path = `states/home-${state}-${w}x${h}-${theme}.png`;
        await page.screenshot({ path: `${out}/${path}` });
        written.push(path);
      }
    }
    await page.setViewportSize({ width: 390, height: 500 });
    await page.goto(`${base}?screen=chat`);
    await page.waitForLoadState("networkidle");
    await page.click(".nova-composer textarea");
    for (let i = 1; i <= 30; i++) {
      await page.keyboard.type(`line ${i} of a long draft`);
      if (i < 30) await page.keyboard.press("Shift+Enter");
    }
    const path = `graphite/chat-phone-390x500-long-draft-${theme}.png`;
    await page.screenshot({ path: `${out}/${path}` });
    written.push(path);
  }

  // Short phone windows (a phone on its side, and 390x500), phone layout:
  // hub offline and service down, a send queued, then a 12-line draft. The
  // conversation keeps its quarter, the field gives way, the status lines
  // stay above the tab bar.
  for (const theme of themes) {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    for (const [w, h] of [[667, 375], [740, 360], [568, 320], [390, 500]]) {
      await page.setViewportSize({ width: w, height: h });
      for (const state of ["hub-offline", "service-down"]) {
        await page.goto(`${base}?screen=chat&state=${state}`);
        await page.waitForLoadState("networkidle");
        await page.click(".nova-composer textarea");
        await page.keyboard.type("Merge #3 once Codex approves.");
        await page.keyboard.press("Enter");
        await page.waitForSelector(".nova-composer-feedback");
        for (let i = 1; i <= 12; i++) {
          await page.keyboard.type(`line ${i} of a long draft`);
          if (i < 12) await page.keyboard.press("Shift+Enter");
        }
        const path = `states/chat-${state}-${w}x${h}-long-draft-${theme}.png`;
        await page.screenshot({ path: `${out}/${path}` });
        written.push(path);
      }
      await shoot("screen=sessions&state=hub-offline", `states/sessions-hub-offline-${w}x${h}-${theme}.png`);
    }
  }

  // The desktop sidebar fitting: loaded fresh at a small size, and resized
  // live (no reload) from 1440x900 down and back up.
  for (const theme of themes) {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    for (const [w, h] of [[1100, 600], [1100, 480], [1024, 400], [1024, 360]]) {
      await page.setViewportSize({ width: w, height: h });
      await shoot("screen=chat", `graphite/chat-desktop-${w}x${h}-${theme}.png`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}?screen=chat`);
    await page.waitForLoadState("networkidle");
    for (const [w, h] of [[1100, 480], [1024, 400], [1440, 900]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(200);
      const path = `graphite/resize-chat-from-1440x900-to-${w}x${h}-${theme}.png`;
      await page.screenshot({ path: `${out}/${path}` });
      written.push(path);
    }
  }
  return written.length;
}
