import { defineConfig } from "vite";

// Gallery for design review screenshots. React's automatic JSX runtime via
// Vite's built-in Oxc transform -- no React plugin needed (no fast refresh).
export default defineConfig({
  root: new URL(".", import.meta.url).pathname,
  oxc: { jsx: { runtime: "automatic" } },
  server: { port: 5199, strictPort: true, host: "127.0.0.1", fs: { allow: [".."] } },
});
