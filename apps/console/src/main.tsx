import "@nova/design-system/styles.css";
import { StrictMode } from "react";
import { fitPhone } from "@nova/design-system";
import { createRoot } from "react-dom/client";
import { createHubClient } from "./api.ts";
import { App } from "./App.tsx";
import { createAppUpdate } from "./app-update.ts";
import { awayFromHub, createTokenStore } from "./auth.ts";
import { Phone } from "./phone.ts";

// Light or dark follows the system setting (the design system's tokens).
const tokens = createTokenStore();
const ask = (input: string, init?: RequestInit) => fetch(input, init);
// Away from the hub's machine this device signs in as a paired phone; phones are managed at the machine.
const away = awayFromHub();
const phone = away ? new Phone(ask) : undefined;
const client = createHubClient(ask, { token: tokens.get, signer: phone });

// The service worker (service-worker.js) is made by the build; the dev server has none.
const update = import.meta.env.PROD && "serviceWorker" in navigator ? createAppUpdate(navigator.serviceWorker) : undefined;
fitPhone();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App client={client} tokens={tokens} update={update} phone={phone} phones={away ? undefined : client} />
  </StrictMode>,
);
