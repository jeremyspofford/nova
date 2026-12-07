import "@nova/design-system/styles.css";
import { StrictMode } from "react";
import { fitPhone } from "@nova/design-system";
import { createRoot } from "react-dom/client";
import { createHubClient } from "./api.ts";
import { App } from "./App.tsx";
import { createAppUpdate } from "./app-update.ts";
import { createTokenStore } from "./auth.ts";

// Light or dark follows the system setting (the design system's tokens).
const tokens = createTokenStore();
const client = createHubClient((input, init) => fetch(input, init), { token: tokens.get });

// The service worker (service-worker.js) is made by the build; the dev server has none.
const update = import.meta.env.PROD && "serviceWorker" in navigator ? createAppUpdate(navigator.serviceWorker) : undefined;
fitPhone();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App client={client} tokens={tokens} update={update} />
  </StrictMode>,
);
