// Activity parts: ActivityList in each state, ConfirmBar, Prose, Actions, the
// critical Button and a Page's notices. The work shown is what the repo's own
// dev worker does (core/hub/composition-root/count-files-worker.dev.ts: it
// counts files); the times and spend are example copy, none of it live state.
import { CirclePause, CirclePlay, CircleStop, CloudOff } from "lucide-react";
import { useState } from "react";
import { Actions, ActivityList, Button, ConfirmBar, Header, Notice, Orb, Page, Prose, Section } from "../src/index.ts";
import type { ActivityRowData } from "../src/index.ts";

export function ActivityScreen() {
  const [confirming, setConfirming] = useState(true);
  const controls = (icon: typeof CirclePause, label: string) => (
    <>
      <Button variant="quiet" icon={icon} label={label} />
      <Button variant="quiet" icon={CircleStop} label="Stop" />
    </>
  );
  const coordinator: ActivityRowData = {
    id: "docs",
    title: "Measure the docs: count the spec and the decision records, then add them up",
    href: "?screen=activity",
    status: "live",
    line: "Running · waiting for 2 subagents",
    time: "4m 12s",
    facts: "$0.03 of $2.00 · on hub",
    actions: controls(CirclePause, "Pause"),
    children: [
      { id: "adr", title: "Count the decision records", href: "?screen=activity", status: "attention", line: "Needs your answer · docs/adr has four decision records and a README. Should the README count as one of them?", wrapLine: true, time: "4m 10s", facts: "$0.02 of $0.20 · subagent · on hub", actions: <Button variant="quiet" icon={CircleStop} label="Stop" /> },
      { id: "spec", title: "Count the files in the spec", href: "?screen=activity", status: "live", line: "Running · counted 3 of 7 files", time: "4m 10s", facts: "$0.03 of $0.20 · subagent · on hub", actions: controls(CirclePause, "Pause") },
    ],
  };
  const core: ActivityRowData = {
    id: "core",
    title: "Count every file under core",
    href: "?screen=activity",
    status: "off",
    line: "Paused by you · counted 12 of 40 files",
    time: "59m 59s",
    facts: "$0.12 of $2.00 · on hub",
    actions: controls(CirclePlay, "Resume"),
    ...(confirming ? { below: <ConfirmBar returnFocus={() => {}} question="Stop “Count every file under core”? It can't be undone." confirmLabel="Stop for good" keepLabel="Keep it going" onConfirm={() => setConfirming(false)} onKeep={() => setConfirming(false)} /> } : {}),
  };
  const finished: ActivityRowData[] = [
    { id: "architecture", title: "Count the files in the architecture docs", href: "?screen=activity", status: "idle", line: "Finished · 1 files, 11710 bytes", time: "1s", facts: "$0.01 of $2.00 · on hub" },
    { id: "budget", title: "Count the files in the spec, with a 50 cent budget", href: "?screen=activity", status: "down", line: "Stopped at its budget · the run spent $0.60, past its $0.50 budget", time: "1s", facts: "$0.60 of $0.50 · on hub" },
  ];
  return (
    <>
      <Header mark={<Orb />} title="Activity" meta="ActivityList, ConfirmBar, Prose, Actions and page notices, with example copy" />
      <Page width="reading" notices={<Notice icon={CloudOff}>A page's notices sit at its top, inside its scroll region.</Notice>}>
        <Section title="Needs your answer">
          <ActivityList label="Needs your answer" items={[coordinator]} onOpen={() => {}} />
        </Section>
        <Section title="Now">
          <ActivityList label="Now" items={[core]} onOpen={() => {}} />
        </Section>
        <Section title="Finished">
          <ActivityList label="Finished" items={finished} onOpen={() => {}} />
        </Section>
        <Section title="Prose and Actions">
          <Prose lead>{"docs/adr has four decision records and a README.\nShould the README count as one of them?"}</Prose>
        </Section>
        <Actions>
          <Button icon={CirclePause}>Pause</Button>
          <Button icon={CircleStop}>Stop</Button>
          <Button onClick={() => setConfirming(true)}>Show the question again</Button>
        </Actions>
      </Page>
    </>
  );
}
