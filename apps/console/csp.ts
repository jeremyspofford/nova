// The console's Content Security Policy, set as a <meta> in index.html (a
// test keeps the two equal). The console talks only to its own origin: in
// development the Vite proxy forwards /api and /health to the hub
// (vite.config.ts, NOVA_HUB), and a deployed console is served next to the
// hub, so connect-src is 'self'. No inline script, no eval. The mark image
// may be inlined by the build (data:), as is the empty favicon.
export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'";

/**
 * The dev server's policy: Vite injects each stylesheet as an inline <style>
 * element for hot reload, so only there are inline styles allowed. Scripts
 * stay 'self' (Vite's client is a module file; its HMR socket is this origin).
 */
export function devCsp(policy: string): string {
  return policy.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'");
}
