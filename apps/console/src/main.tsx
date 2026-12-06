import "@nova/design-system/styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createHubClient } from "./api.ts";
import { App } from "./App.tsx";

// Light or dark follows the system setting (the design system's tokens).
const client = createHubClient((input, init) => fetch(input, init));

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App client={client} />
  </StrictMode>,
);
