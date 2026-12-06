// Screenshots of the real console against a real dev hub, through the
// Playwright MCP (browser_run_code_unsafe). Paste as the code body with
// SCENE and HASH set, or call shoot(page, scene, hash, prepare?).
// Saves apps/console/screenshots/<scene>-<phone|desktop>-<light|dark>.png.
async function shoot(page, scene, hash, prepare) {
  const out = "/home/jeremy/workspace/nova/.worktrees/p1-3-console/apps/console/screenshots";
  const sizes = { phone: [390, 844], desktop: [1440, 900] };
  const done = [];
  for (const [device, [w, h]] of Object.entries(sizes)) {
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width: w, height: h });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.goto(`http://127.0.0.1:5200/${hash}`);
      await page.waitForTimeout(700);
      if (prepare) await prepare(page, device);
      const file = `${out}/${scene}-${device}-${theme}.png`;
      await page.screenshot({ path: file });
      done.push(file);
    }
  }
  return done;
}
