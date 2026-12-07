// The console's built files (apps/console, `npm run build -w @nova/console`),
// served by the hub itself so that the app and the API are one origin.
//
// They are the app's shell: code, styles, icons. They hold nothing of the
// owner's, and they are the one thing the hub gives to a caller who is not
// signed in (the sign-in screen is in them). The browser guards (server.ts)
// apply first. Only files read from the folder when the hub started are ever
// served, by exact path: a request never reaches the file system, so no path
// can leave the folder, and a build that runs meanwhile cannot mix two
// versions. A new build is served after the hub's next start.

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

/** Names with a content hash in them, so what is behind a name never changes. */
const HASHED = /^\/assets\/[^/]+-[A-Za-z0-9_-]{8}\.\w+$/;

const HEADERS = {
  // index.html carries the console's own, narrower policy as well (apps/console/csp.ts); this one also
  // covers the service worker, and only a header can refuse framing.
  "content-security-policy": "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

interface ConsoleFile {
  body: Buffer;
  type: string;
  etag: string;
  cache: string;
}

export type ConsoleFiles = ReadonlyMap<string, ConsoleFile>;

/** Reads the built console. Undefined when there is none there (not built yet). */
export function readConsole(dir: string): ConsoleFiles | undefined {
  const files = new Map<string, ConsoleFile>();
  const walk = (at: string, path: string): void => {
    for (const name of readdirSync(at)) {
      const file = join(at, name);
      const stat = lstatSync(file); // a link is neither: it is not followed
      if (stat.isDirectory()) walk(file, `${path}${name}/`);
      const type = TYPES[extname(name)];
      if (!stat.isFile() || type === undefined) continue;
      const body = readFileSync(file);
      const url = `${path}${name}`;
      files.set(url === "/index.html" ? "/" : url, {
        body,
        type,
        etag: `"${createHash("sha256").update(body).digest("base64url")}"`,
        cache: HASHED.test(url) ? "public, max-age=31536000, immutable" : "no-cache",
      });
    }
  };
  try {
    walk(dir, "/");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw e;
  }
  return files.has("/") ? files : undefined;
}

/** Answers a request for one of the console's files; false when it is for something else. */
export function serveConsole(files: ConsoleFiles, req: IncomingMessage, res: ServerResponse, path: string): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const f = files.get(path);
  if (!f) return false;
  const headers = { ...HEADERS, "cache-control": f.cache, etag: f.etag };
  if (req.headers["if-none-match"] === f.etag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  res.writeHead(200, { ...headers, "content-type": f.type, "content-length": f.body.length });
  res.end(req.method === "HEAD" ? undefined : f.body);
  return true;
}
