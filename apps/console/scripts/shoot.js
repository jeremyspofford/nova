// Screenshots of the real console against a real dev hub, through the
// Playwright MCP (browser_run_code_unsafe). Paste this function into a code
// body and call shoot(page, scene, hash, { token, prepare, routes, after }).
// Saves <out>/<scene>-<device>-<light|dark>.png, for the
// devices asked for: phone 390x844 and desktop 1440x900 by default; small
// (a 360x640 phone), landscape (an 844x390 phone on its side) and se (an
// iPhone SE on its side, 568x320) on request.
//
// token: the dev sign-in token the hub printed (in <dataDir>/dev-auth-token);
// it is put in the tab's sessionStorage the way the sign-in screen keeps it.
// null shows the sign-in screen. prepare(page, device) runs after loading.
// routes: [[urlPattern, handler]] installed with page.route before loading and
// removed after the shot. Used only for states today's hub cannot produce for
// the owner (a seat hidden from a non-owner principal, a seat move, which needs
// a connected seat); each such scene says so in perf.md / the PR.
// after(page, device): runs after each shot (e.g. delete the message a scene
// sent, so the next shot starts from the same conversation).
// simulated: true for a scene whose state comes from page.route rather than
// the hub (see perf.md). Its files are named <scene>-simulated-<device>-
// <theme>.png and carry a small "Simulated" caption in the top-right corner,
// so a simulated screenshot is never mistaken for the real hub's.
// out: the folder to save in. Always given, so a run in one worktree never
// writes into another.
// base: the console's address (another dev server, e.g. one on a hub that
// drives a seat).
async function shoot(page, scene, hash, { token = null, prepare, routes = [], after, devices = ["phone", "desktop"], themes = ["light", "dark"], simulated = false, base = "http://127.0.0.1:5200/", out } = {}) {
  if (!out) throw new Error("say where the screenshots go: out, this worktree's apps/console/screenshots");
  const sizes = { phone: [390, 844], desktop: [1440, 900], small: [360, 640], landscape: [844, 390], se: [568, 320] };
  const done = [];
  for (const device of devices) {
    const [w, h] = sizes[device];
    for (const theme of themes) {
      await page.setViewportSize({ width: w, height: h });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.goto(base + "#sessions");
      await page.evaluate((t) => {
        sessionStorage.clear();
        if (t) sessionStorage.setItem("nova-hub-token", t);
      }, token);
      for (const [pattern, handler] of routes) await page.route(pattern, handler);
      await page.goto(base + hash);
      await page.reload();
      await page.waitForTimeout(800);
      if (prepare) await prepare(page, device);
      if (simulated) {
        await page.evaluate(() => {
          const tag = document.createElement("div");
          tag.textContent = "Simulated";
          tag.setAttribute("aria-hidden", "true");
          Object.assign(tag.style, { position: "fixed", top: "6px", right: "6px", zIndex: "2147483647", padding: "1px 6px", font: "600 11px/16px system-ui, sans-serif", color: "#fff", background: "rgba(176, 0, 32, 0.85)", borderRadius: "4px", pointerEvents: "none" });
          document.body.append(tag);
        });
      }
      const file = `${out}/${scene}${simulated ? "-simulated" : ""}-${device}-${theme}.png`;
      await page.screenshot({ path: file });
      done.push(file);
      await page.unrouteAll({ behavior: "ignoreErrors" });
      if (after) await after(page, device);
    }
  }
  return done;
}
