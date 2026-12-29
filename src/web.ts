import express from "express";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/** Same-origin web console. API and Router paths never fall back to the page. */
export function webConsole(root: string): express.RequestHandler {
  const directory = resolve(root);
  if (!existsSync(join(directory, "index.html"))) throw new Error("web_console_index_missing");
  const policy = [
    "default-src 'self'",
    "connect-src 'self'",
    // blob: shows ledger attachment images, which are fetched with the bearer header (agent-router ADR 0005 16.5).
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    // React and the shared UI set dynamic sizes through style attributes.
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-src 'self' https://live.browser.run",
    "frame-ancestors 'none'",
  ].join("; ");
  const headers = (res: express.Response) => res.set({
    "Content-Security-Policy": policy,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  const assets = express.static(directory, {
    index: false,
    setHeaders: (res, path) => {
      headers(res);
      res.set("Cache-Control", path.endsWith("/version.json") ? "no-store" : path.includes(`${join(directory, "assets")}`) ? "public, max-age=31536000, immutable" : "no-cache");
    },
  });
  return (req, res, next) => {
    // This shell is static. Only the signed-in console obtains a page and posts it to its own frame.
    if (req.path === "/_mau/app-frame" && req.method === "GET") {
      headers(res);
      res.set("Cache-Control", "no-store");
      res.set("Content-Security-Policy", "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'");
      res.type("html").send(`<!doctype html><meta charset="utf-8"><script>
        addEventListener("message", function mount(e) {
          if (e.source !== parent || parent === window || e.origin !== location.origin || typeof e.data?.html !== "string") return;
          removeEventListener("message", mount);
          document.open();
          document.write(e.data.html);
          document.close();
        });
        parent.postMessage({type:"mau-frame-ready"},"*");
      </script>`);
      return;
    }
    if (req.path.startsWith("/_") || /^\/health(?:\/|$)/i.test(req.path)) return next();
    assets(req, res, () => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      headers(res);
      res.set("Cache-Control", "no-cache");
      // Relative to root: dotfile rules apply inside the console, not to its install path.
      res.sendFile("index.html", { root: directory });
    });
  };
}
