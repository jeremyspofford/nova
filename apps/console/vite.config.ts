import { defineConfig } from "vite";

// The console in development. React's automatic JSX runtime via Vite's
// built-in Oxc transform (as the design system gallery does; no React plugin).
//
// The dev proxy sends /api and /health to a hub running on this machine
// (npm run hub -- --dev-auth, listening on 127.0.0.1:7300). It adds no
// X-Forwarded-* headers (xfwd is off), so the hub's dev sign-in, which only
// trusts direct loopback requests, sees the proxy's own loopback connection.
// Set NOVA_HUB to point it at another hub.
const hub = process.env["NOVA_HUB"] ?? "http://127.0.0.1:7300";

export default defineConfig({
  root: new URL(".", import.meta.url).pathname,
  oxc: { jsx: { runtime: "automatic" } },
  server: {
    port: 5200,
    strictPort: true,
    host: "127.0.0.1",
    proxy: {
      "/api": { target: hub, xfwd: false },
      "/health": { target: hub, xfwd: false },
    },
  },
});
