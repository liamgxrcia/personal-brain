import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appTpl = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");

// Three linked notes set in a pane of plate glass; the far edge carries the accent green.
export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#294440"/><stop offset=".55" stop-color="#101a1a"/><stop offset="1" stop-color="#0b1112"/></linearGradient>
    <linearGradient id="rim" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".75"/><stop offset=".35" stop-color="#fff" stop-opacity=".16"/><stop offset=".65" stop-color="#86dcc4" stop-opacity=".25"/><stop offset="1" stop-color="#86dcc4"/></linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#bg)"/>
  <rect x="106" y="106" width="300" height="300" rx="78" fill="#fff" fill-opacity=".07" stroke="url(#rim)" stroke-width="9"/>
  <path d="M190 204 322 232 228 324Z" fill="none" stroke="#e8eeec" stroke-opacity=".6" stroke-width="13" stroke-linejoin="round"/>
  <g fill="#e8eeec"><circle cx="190" cy="204" r="25"/><circle cx="322" cy="232" r="25"/></g><circle cx="228" cy="324" r="36" fill="#86dcc4"/>
</svg>`;

// iOS ignores SVG home-screen icons, so a PNG of the same mark is inlined.
const ICON_PNG = "data:image/png;base64," + fs.readFileSync(path.join(__dirname, "icon-180.png")).toString("base64");

export const MANIFEST_JSON = JSON.stringify({
  name: "Personal Brain",
  short_name: "Brain",
  description: "Plain Markdown notes, journal and graph, shared by you and your AI agents.",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: "#0a0f10",
  theme_color: "#0a0f10",
  icons: [
    { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" },
    { src: ICON_PNG, sizes: "180x180", type: "image/png" },
  ],
}, null, 2);

export const SW_JS = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});`;

const appHtml = appTpl.replace("{{ICON_PNG}}", ICON_PNG);

export function renderAppHtml() {
  return appHtml;
}
