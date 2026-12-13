// Parts: the form and detail components the console's drill-in pages are
// built from (BackLink, Field, Form, Choices, ReplyText, Facts), each shown in its
// states. The copy is example copy for the components, about the machines
// data.ts allows (the Dell and the Beelink); none of it is live state.
import { useState } from "react";
import { BackLink, Button, Choices, Code, Composer, Facts, Field, Form, Header, Message, Orb, Page, ReplyText, Section } from "../src/index.ts";
import type { ChoiceOption } from "../src/index.ts";

const seatChoices: ChoiceOption[] = [
  { value: "", label: "Let Nova pick", detail: "Claude on Dell XPS 8960. The default seat, and it can do chat." },
  { value: "claude-dell", label: "Claude on Dell XPS 8960", status: { status: "live", words: "Connected" } },
  {
    value: "claude-beelink",
    label: "Claude on Beelink",
    status: { status: "off", words: "Not connected" },
    detail: "It is not connected: its machine Beelink is offline.",
    unavailable: true,
  },
];

const reply = `## What is left to move

Two things, **both small**. The [restic manual](https://restic.readthedocs.io/en/stable/) covers the first.

1. Copy the snapshots
   - not the *cache*
2. Point \`novad\` at the new folder

| Machine | Disk | Free |
|:--|--:|--:|
| Dell XPS 8960 | 2 TB | 1.1 TB |
| Beelink | 512 GB | 200 GB |

\`\`\`sh
restic -r /srv/backups copy --from-repo /mnt/old/backups --tag nova --verbose
\`\`\`

> An image in a reply is a link, never loaded: ![the graph](https://example.com/graph.png)`;

export function PartsScreen({ onBack }: { onBack: () => void }) {
  const [namespace, setNamespace] = useState("personal");
  const [project, setProject] = useState("Nova!");
  const [token, setToken] = useState("");
  const [seat, setSeat] = useState("");
  return (
    <>
      <Header back={<BackLink href="?screen=chat" label="Sessions" onClick={onBack} />} backOnDesktop mark={<Orb />} title="Parts" meta="BackLink, Field, Form, Choices, ReplyText, Facts and Code, with example copy" />
      <Page width="reading">
        <Section title="Form, Field and Choices">
          <Form
            label="Start a session"
            onSubmit={() => {}}
            actions={
              <>
                <Button variant="primary" disabled>
                  Start session
                </Button>
                <Button onClick={onBack}>Cancel</Button>
              </>
            }
          >
            <Field label="Namespace" name="namespace" value={namespace} onChange={setNamespace} hint="Where this session's messages are kept, e.g. personal or client/acme." />
            <Field label="Project" name="project" value={project} onChange={setProject} error="Use lower-case letters, digits and dashes, e.g. nova or home-lab." />
            <Field label="Sign-in token" name="token" type="password" value={token} onChange={setToken} placeholder="Paste the token the hub printed" />
            <Choices legend="Which seat answers" name="seat" value={seat} options={seatChoices} onChange={setSeat} />
          </Form>
        </Section>
        <Section title="ReplyText, and Composer with Stop">
          <Message from="nova" time="09:41">
            <ReplyText text={reply} />
          </Message>
          <Composer placeholder="Message Claude" hint="Claude on Dell XPS 8960 · Replying" onSend={() => "sent"} onStop={() => {}} />
        </Section>
        <Section title="Code">
          <Code label="Type this on your phone" value="K7QM-4T2X" />
        </Section>
        <Section title="Facts">
          <Facts
            items={[
              { label: "Seat", value: "Claude on Dell XPS 8960" },
              { label: "Kind", value: "Subscription" },
              { label: "Where data goes", value: "Leaves your machines (cloud)" },
              { label: "Now", value: "Connected" },
              { label: "Can it change?", value: "Only on its own: when its seat hits its usage limit, the session moves to another seat that can take it, and the chat says so." },
            ]}
          />
        </Section>
      </Page>
    </>
  );
}
