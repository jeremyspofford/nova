// Screenshots of the real console against a real dev hub, through the
// Playwright MCP (browser_run_code_unsafe). Call
// shoot(page, scene, hash, { token, prepare }) from a code body.
// Saves apps/console/screenshots/<scene>-<phone|desktop>-<light|dark>.png.
//
// token: the dev sign-in token the hub printed (in <dataDir>/dev-auth-token);
// it is put in the tab's sessionStorage the way the sign-in screen keeps it.
// null shows the sign-in screen. prepare(page, device) runs after loading.
async function shoot(page, scene, hash, { token = null, prepare } = {}) {
  const out = "/home/jeremy/workspace/nova/.worktrees/p1-3-console/apps/console/screenshots";
  const base = "http://127.0.0.1:5200/";
  const sizes = { phone: [390, 844], desktop: [1440, 900] };
  const done = [];
  for (const [device, [w, h]] of Object.entries(sizes)) {
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width: w, height: h });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.goto(base + "#sessions");
      await page.evaluate((t) => {
        sessionStorage.clear();
        if (t) sessionStorage.setItem("nova-hub-token", t);
      }, token);
      await page.goto(base + hash);
      await page.reload();
      await page.waitForTimeout(800);
      if (prepare) await prepare(page, device);
      const file = `${out}/${scene}-${device}-${theme}.png`;
      await page.screenshot({ path: file });
      done.push(file);
    }
  }
  return done;
}
