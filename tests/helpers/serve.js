// Serves the repo folder to a Playwright page at https://pos.test/ without any network.
// pos.html is switched to local-only mode IN MEMORY (the repo file is not changed); the Supabase CDN is blocked.
import {readFileSync, existsSync, statSync} from "node:fs";
import {resolve, extname} from "node:path";
import {REPO, posSource} from "./loadPos.js";

const TYPES = {".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon", ".txt": "text/plain", ".webmanifest": "application/manifest+json", ".css": "text/css"};

export async function servePos(page, {prints = true} = {}) {
  const pos = posSource();
  await page.route("**/*", async route => {
    const u = new URL(route.request().url());
    if (u.hostname !== "pos.test") return route.abort();
    const p = decodeURIComponent(u.pathname.replace(/^\/+/, "")) || "index.html";
    if (p === "pos.html") return route.fulfill({status: 200, contentType: "text/html", body: pos});
    const f = resolve(REPO, p);
    if (!f.startsWith(REPO) || !existsSync(f) || !statSync(f).isFile()) return route.fulfill({status: 404, body: ""});
    return route.fulfill({status: 200, contentType: TYPES[extname(f)] || "application/octet-stream", body: readFileSync(f)});
  });
  if (prints) await page.addInitScript(() => { window.print = () => { window.__printCalls = (window.__printCalls || 0) + 1; }; });
}

// every printed ticket/receipt is kept in window.__prints instead of going to the printer
export async function capturePrints(page) {
  await page.evaluate(() => { window.__prints = []; printHTML = h => { window.__prints.push(h); }; });
}
