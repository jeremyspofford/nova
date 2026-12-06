// Screenshot matrix for design review. Run through the Playwright MCP
// (browser_run_code_unsafe with filename=<this file>) while the gallery dev
// server runs: npm run gallery -w @nova/design-system
async (page) => {
  const base = "http://127.0.0.1:5199/";
  const out = "/home/jeremy/workspace/nova/.worktrees/p0-2-design-system/packages/design-system/screenshots";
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
      for (const variant of ["graphite", "linen", "deep-field"]) {
        for (const screen of ["chat", "home"]) {
          await shoot(`variant=${variant}&screen=${screen}`, `${variant}/${screen}-${device}-${theme}.png`);
        }
        if (device === "phone") await shoot(`variant=${variant}&screen=sessions`, `${variant}/sessions-phone-${theme}.png`);
      }
      for (const screen of ["chat", "home"]) {
        for (const state of ["loading", "empty", "error", "hub-offline", "service-down"]) {
          await shoot(`variant=graphite&screen=${screen}&state=${state}`, `states/${screen}-${state}-${device}-${theme}.png`);
        }
      }
    }
  }
  return written.length;
}
