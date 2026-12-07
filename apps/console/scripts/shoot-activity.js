// The Activity view's screenshots, with shoot() from shoot.js (paste both).
// shootActivity(page, hub, { token, base, out }), once per hub, the console
// pointed at that hub:
//   "mixed"  a hub with one run per state (perf.md "Activity" lists them)
//   "paced"  a hub whose daily background budget is used up
//   "empty"  a hub with the agent runtime and no runs (hub:agents-demo)
// Scenes with simulated: true throw the hub's answers away or replace them
// with page.route; the runs in them are still the hub's.
async function shootActivity(page, hub, { token, base, out, only }) {
  const done = [];
  const scene = async (name, hash, o = {}) => {
    if (only && !only.includes(name)) return;
    done.push(...(await shoot(page, name, hash, { token, base, out, ...o })));
  };
  if (hub === "empty") return (await scene("activity-empty", "#activity"), done);
  if (hub === "paced") return (await scene("activity-paced", "#activity"), done);

  await page.goto(base);
  const agents = await page.evaluate(async ([b, t]) => (await (await fetch(`${b}api/agents`, { headers: { authorization: `Bearer ${t}` } })).json()).agents, [base, token]);
  const id = (f, what) => (agents.find(f) ?? (() => { throw new Error(`the hub has no run ${what}`); })()).run.id;
  const status = (s) => id((v) => v.run.status === s && !v.run.parentRunId, s);
  const wait = (ms) => page.waitForTimeout(ms);
  const question = id((v) => v.run.status === "parked" && v.run.parentRunId, "asking a question");
  const limit = id((v) => v.run.status === "parked" && !v.run.parentRunId, "at a usage limit");
  const coordinator = agents.find((v) => v.run.id === question).run.parentRunId;
  // A run that goes on for as long as the screenshots take.
  const running = id((v) => v.run.status === "running" && !v.run.parentRunId && v.run.id !== coordinator && v.run.goal.endsWith("contracts"), "running under contracts");
  const end = () => page.evaluate(() => { const p = document.querySelector(".nova-page"); p.scrollTop = p.scrollHeight; });
  const everySize = ["phone", "desktop", "small", "landscape", "se"];

  // The real hub, as it is.
  await scene("activity", "#activity", { devices: everySize });
  await scene("activity-finished", "#activity", { prepare: end });
  await scene("activity-stop-confirm", "#activity", { prepare: async () => { await page.locator(".nova-activity-actions button[aria-label^='Stop']").nth(1).click(); await wait(200); } });
  await scene("run-running", `#activity/${running}`);
  await scene("run-coordinator", `#activity/${coordinator}`, { prepare: end });
  await scene("run-stop-confirm", `#activity/${coordinator}`, { prepare: async () => { await page.click("button:has-text('Stop')"); await wait(200); } });
  await scene("run-question", `#activity/${question}`, { devices: everySize });
  await scene("run-usage-limit", `#activity/${limit}`);
  await scene("run-paused-by-you", `#activity/${id((v) => v.run.kind === "scheduled" && v.run.status === "paused", "paused by the owner")}`);
  await scene("run-paused-while-you-work", `#activity/${id((v) => v.run.kind !== "scheduled" && v.run.status === "paused", "preempted")}`);
  await scene("run-waiting-seat", `#activity/${id((v) => v.waiting?.code === "seat-resting", "waiting for a resting seat")}`);
  for (const [name, s] of [["succeeded", "succeeded"], ["failed", "failed"], ["stopped", "cancelled"]]) await scene(`run-${name}`, `#activity/${status(s)}`);
  await scene("run-not-found", "#activity/no-such-run");
  await scene("activity-signed-out", "#activity", { token: null });

  // Simulated failures.
  const answer = (code, error) => (r) => r.fulfill({ status: code, contentType: "application/json", body: JSON.stringify({ error: { message: "simulated", retryable: false, ...error } }) });
  const list = /\/api\/agents$/;
  const post = (handler) => (r) => (r.request().method() === "POST" ? handler(r) : r.fallback());
  const sim = (name, hash, o) => scene(name, hash, { simulated: true, ...o });
  const away = async () => {
    await page.route("**/api/**", (r) => r.abort());
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await wait(900);
  };
  const type = async (text) => { await page.fill("textarea", text); await page.click("button[aria-label=Send]"); await wait(900); };
  const pause = async () => { await page.locator(`.nova-activity-item:has(#nova-activity-${running}) button[aria-label^="Pause"]`).last().click(); await wait(900); await page.locator(`#nova-activity-${running}`).evaluate((el) => el.scrollIntoView({ block: "center" })); };

  await sim("activity-loading", "#activity", { routes: [[list, () => new Promise(() => {})]] });
  await sim("activity-runtime-absent", "#activity", { routes: [[list, answer(404, { code: "not-found" })]] });
  await sim("activity-error", "#activity", { routes: [[list, answer(503, { code: "unavailable", message: "the run store could not be read", retryable: true })]] });
  await sim("activity-offline-cold", "#activity", { routes: [["**/api/**", (r) => r.abort()]] });
  await sim("activity-offline", "#activity", { prepare: away });
  await sim("run-offline", `#activity/${running}`, { prepare: away });
  await sim("activity-not-owner", "#activity", { routes: [["**/api/agents/*/pause", answer(403, { code: "permission-denied" })]], prepare: pause });
  const lost = [["**/api/agents/*/pause", async (r) => { await page.route("**/api/**", (x) => x.abort()); await r.abort("connectionreset"); }]];
  await sim("activity-pause-unconfirmed", "#activity", { routes: lost, prepare: pause });
  const stop = async () => { await page.click("main button:has-text('Stop')"); await page.click("text=Stop for good"); await wait(1500); };
  await sim("run-not-stopped", `#activity/${coordinator}`, { devices: everySize, routes: [["**/api/agents/*/stop", (r) => r.abort("connectionreset")]], prepare: stop });
  await sim("run-stop-unconfirmed", `#activity/${coordinator}`, { routes: [["**/api/agents/*/stop", async (r) => { await page.route("**/api/**", (x) => x.abort()); await r.abort("connectionreset"); }]], prepare: async () => { await stop(); await page.click(".nova-header button:has-text('Why')"); await wait(300); } });
  await sim("run-answer-not-sent", `#activity/${question}`, { devices: [...everySize], routes: [["**/api/agents/*/answer", post(answer(403, { code: "permission-denied" }))]], prepare: () => type("Count the four records only.") });
  await sim("run-answer-unconfirmed", `#activity/${question}`, { routes: [["**/api/agents/*/answer", async (r) => { await page.route("**/api/**", (x) => x.abort()); await r.abort("connectionreset"); }]], prepare: () => type("Count the four records only.") });
  // A run ends while the list is open: its row stays where it is, and the header offers Sort.
  await sim("activity-sort", "#activity", {
    prepare: async () => {
      await page.route(list, async (r) => {
        const res = await r.fetch();
        const body = await res.json();
        const v = body.agents.find((x) => x.run.id === running);
        Object.assign(v.run, { status: "succeeded", summary: "counted 87 files", finishedAt: new Date().toISOString() });
        await r.fulfill({ response: res, json: body });
      });
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await wait(900);
      await page.locator(`#nova-activity-${running}`).evaluate((el) => el.scrollIntoView({ block: "center" }));
    },
  });
  await sim("run-answer-kept", `#activity/${question}`, {
    prepare: async () => {
      await page.fill("textarea", "Count the four records only.");
      await page.route(list, async (r) => {
        const res = await r.fetch();
        const body = await res.json();
        const run = body.agents.find((v) => v.run.id === question).run;
        run.status = "running";
        delete run.parkedQuestion;
        body.agents.find((v) => v.run.id === question).doing = "counted 1 of 4 files";
        await r.fulfill({ response: res, json: body });
      });
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await wait(900);
    },
  });
  // The list as the hub would give it after `change`.
  const then = async (change) => {
    await page.route(list, async (r) => {
      const res = await r.fetch();
      const body = await res.json();
      change(body.agents);
      await r.fulfill({ response: res, json: body });
    });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await wait(900);
  };
  const at = (agents) => agents.find((v) => v.run.id === question);
  // The run asks something else while an answer is typed.
  await sim("run-question-changed", `#activity/${question}`, {
    prepare: async () => {
      await page.fill("textarea", "Count the four records only.");
      await then((agents) => Object.assign(at(agents).run, { parkedQuestion: "Should the drafts folder be deleted as well?", updatedAt: new Date().toISOString() }));
    },
  });
  // An answer's outcome is lost, and the list then shows the run going on.
  await sim("run-answer-likely", `#activity/${question}`, {
    routes: [["**/api/agents/*/answer", async (r) => { await page.route("**/api/**", (x) => x.abort()); await r.abort("connectionreset"); }]],
    prepare: async () => {
      await type("Count the four records only.");
      await page.unroute("**/api/**");
      await then((agents) => {
        Object.assign(at(agents).run, { status: "running", updatedAt: new Date().toISOString() });
        delete at(agents).run.parkedQuestion;
        at(agents).doing = "counted 1 of 4 files";
      });
    },
  });
  // A run starts while the list is open: it goes under New, at the end.
  await sim("activity-new", "#activity", {
    prepare: async () => {
      await then((agents) => {
        const v = structuredClone(agents.find((x) => x.run.id === running));
        Object.assign(v.run, { id: "run-made-up-new", goal: "Count every file under tests", createdAt: new Date().toISOString() });
        agents.push(v);
      });
      await end();
    },
  });
  return done;
}
