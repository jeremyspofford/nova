// Real content for the review screens: the owner's actual machines, seats,
// namespaces and home. No placeholder text.
import type { SessionGroupData } from "../src/index.ts";

export const sessionGroups: SessionGroupData[] = [
  {
    machine: "Dell XPS 8960",
    machineStatus: "Online",
    machineState: "live",
    sessions: [
      { id: "dell-claude-nova", agent: "Claude", project: "nova", title: "Design system tokens", namespace: "personal", status: "live", meta: "now" },
      { id: "dell-codex-nova", agent: "Codex", project: "nova", title: "Hub skeleton", namespace: "personal", status: "attention", meta: "until 14:00" },
      { id: "dell-gemini-nova", agent: "Gemini", project: "nova", title: "Review the contracts PR", namespace: "personal", status: "idle", meta: "08:52" },
    ],
  },
  {
    machine: "Beelink",
    machineStatus: "Hub · online",
    machineState: "live",
    sessions: [
      { id: "beelink-qwen-invoices", agent: "qwen3 8B", project: "invoices", title: "October invoices", namespace: "vividcloud", status: "live", meta: "10:04" },
      { id: "beelink-claude-backup", agent: "Claude", project: "nova", title: "Nightly backup check", namespace: "personal", status: "idle", meta: "06:00" },
    ],
  },
  {
    machine: "Work laptop",
    machineStatus: "Asleep",
    machineState: "off",
    sessions: [
      { id: "work-claude-portal", agent: "Claude", project: "client-portal", title: "Login redirect loop", namespace: "client", status: "off", meta: "Thu" },
    ],
  },
  {
    machine: "iPhone",
    machineStatus: "Online",
    machineState: "live",
    sessions: [
      { id: "iphone-gemini-notes", agent: "Gemini", project: "notes", title: "Voice notes from the drive", namespace: "personal", status: "idle", meta: "Tue" },
    ],
  },
];

export const hubFooter = { live: "Hub: Beelink · online", offline: "Hub: Beelink · not answering since 10:12" };
