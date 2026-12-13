// Makes the built console installable: the web app manifest, the tags in
// index.html that a phone reads when the app is added to the home screen, and
// the service worker with its list of the app's files. Colours come only from
// the design system's tokens. The dev server has none of this.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { theme } from "@nova/design-system/tokens";
import type { Plugin } from "vite";

export const MANIFEST = {
  id: "/",
  name: "Nova",
  short_name: "Nova",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: theme.light.canvas,
  theme_color: theme.light.canvas,
  icons: [
    { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
    { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
    { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
};

const meta = (name: string, content: string, extra: Record<string, string> = {}) => ({ tag: "meta", attrs: { name, content, ...extra }, injectTo: "head" as const });

/**
 * The status bar is iOS's own ("default"): the app starts below it, in either
 * theme. ("black-translucent" would put white digits on the light theme.)
 */
export const HEAD = [
  { tag: "link", attrs: { rel: "manifest", href: "/manifest.webmanifest" }, injectTo: "head" as const },
  { tag: "link", attrs: { rel: "apple-touch-icon", sizes: "180x180", href: "/icons/apple-touch-icon.png" }, injectTo: "head" as const },
  meta("apple-mobile-web-app-capable", "yes"),
  meta("mobile-web-app-capable", "yes"),
  meta("apple-mobile-web-app-title", MANIFEST.name),
  meta("apple-mobile-web-app-status-bar-style", "default"),
  meta("theme-color", theme.light.canvas, { media: "(prefers-color-scheme: light)" }),
  meta("theme-color", theme.dark.canvas, { media: "(prefers-color-scheme: dark)" }),
];

/** The app's own files: index.html (as "/") and what the build made for it. Not the icons and the manifest, which only installing reads. */
export function shellOf(dist: string): Record<string, string> {
  const files = readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(dist, join(e.parentPath, e.name)).split(sep).join("/"))
    .filter((f) => f === "index.html" || f.startsWith("assets/"))
    .sort();
  return Object.fromEntries(files.map((f) => [f === "index.html" ? "/" : `/${f}`, `sha256-${createHash("sha256").update(readFileSync(join(dist, f))).digest("base64")}`]));
}

export function serviceWorker(source: string, shell: Record<string, string>): string {
  const list = JSON.stringify(shell, null, 2);
  // The worker's own code is part of the version: a changed worker never shares a copy with the one before it.
  const version = createHash("sha256").update(source).update(list).digest("hex").slice(0, 16);
  return source.replace("self.__SHELL__", () => list).replace("self.__VERSION__", () => JSON.stringify(version));
}

/** `vite build --mode remove-worker`: a worker that removes itself and its copy from every phone (service-worker-remove.js). */
const REMOVE = "remove-worker";

export function installable(): Plugin {
  let remove = false;
  return {
    name: "nova-installable",
    apply: "build",
    configResolved: (config) => {
      remove = config.mode === REMOVE;
    },
    transformIndexHtml: () => HEAD,
    writeBundle(options) {
      const dist = options.dir!;
      writeFileSync(join(dist, "manifest.webmanifest"), `${JSON.stringify(MANIFEST, null, 2)}\n`);
      const source = (file: string) => readFileSync(join(import.meta.dirname, file), "utf8");
      writeFileSync(join(dist, "sw.js"), remove ? source("service-worker-remove.js") : serviceWorker(source("service-worker.js"), shellOf(dist)));
    },
  };
}
