import { defineConfig } from "vite";
import { CSP, devCsp } from "./csp.ts";
import { installable } from "./pwa.ts";

// The console in development. React's automatic JSX runtime via Vite's
// built-in Oxc transform (as the design system gallery does; no React plugin).
//
// The dev proxy sends /api and /health to a hub running on this machine
// (npm run hub -- --dev-auth, listening on 127.0.0.1:7300). The hub's browser
// guards apply to proxied requests too:
// - changeOrigin rewrites Host to the hub's own address (any other Host is
//   refused with 421, against DNS rebinding);
// - the browser's Origin (this dev server, http://127.0.0.1:5200 or
//   http://localhost:5200) is passed through, so it must be in the hub's
//   allowedOrigins (core/hub/composition-root/hub.dev.json lists both).
// Sign-in is the token the owner pastes on the console's sign-in screen; the
// proxy adds no credentials of its own.
// Set NOVA_HUB to point it at another hub. The page's CSP allows only this
// origin (csp.ts): every hub request goes through the proxy.
const hub = process.env["NOVA_HUB"] ?? "http://127.0.0.1:7300";

export default defineConfig({
  root: new URL(".", import.meta.url).pathname,
  plugins: [
    installable(),
    {
      // index.html carries the production CSP (csp.ts); the dev server adds inline styles for CSS hot reload.
      name: "nova-dev-csp",
      apply: "serve",
      transformIndexHtml: (html) => html.replace(`content="${CSP}"`, `content="${devCsp(CSP)}"`),
    },
  ],
  oxc: { jsx: { runtime: "automatic" } },
  server: {
    port: 5200,
    strictPort: true,
    host: "127.0.0.1",
    proxy: {
      "/api": { target: hub, changeOrigin: true, xfwd: false },
      "/health": { target: hub, changeOrigin: true, xfwd: false },
    },
  },
});
