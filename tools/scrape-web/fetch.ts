// Polite, cached fetcher for www.tricare.mil.
// - respects robots.txt Disallow rules (User-agent: *)
// - at most 1 request/second, strictly sequential
// - caches every raw HTML body to $TRI_RAW/web/<slug>.html (+ <slug>.meta.json with status/headers)
//   and never refetches a URL whose cache file exists.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const UA = "tricare-assistant-prototype/0.1 (research demo; contact: none)";
export const ORIGIN = "https://www.tricare.mil";

const RAW = process.env.TRI_RAW;
if (!RAW) throw new Error("TRI_RAW not set: run `source /d/w/tricare-assistant/env.sh` first");
export const CACHE_DIR = join(RAW, "web");
mkdirSync(CACHE_DIR, { recursive: true });

export interface CachedPage {
  url: string;          // requested URL
  finalUrl: string;     // after redirects
  status: number;
  lastModified?: string;
  fetchedAt: string;
  html: string;
  fromCache: boolean;
}

/** "/Plans/HealthPlans/Prime" -> "plans-healthplans-prime"; "/" -> "home" */
export function pathSlug(pathname: string): string {
  const s = pathname
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase()
    .replace(/\//g, "-")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return s || "home";
}

let lastRequest = 0;
async function throttle() {
  const wait = lastRequest + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRequest = Date.now();
}

let disallow: string[] | null = null;
async function robotsRules(): Promise<string[]> {
  if (disallow) return disallow;
  const cached = join(CACHE_DIR, "_robots.txt");
  let txt: string;
  if (existsSync(cached)) txt = readFileSync(cached, "utf8");
  else {
    await throttle();
    const r = await fetch(`${ORIGIN}/robots.txt`, { headers: { "User-Agent": UA } });
    txt = await r.text();
    writeFileSync(cached, txt);
  }
  // Only the "User-agent: *" group matters for us.
  const rules: string[] = [];
  let inStar = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (key === "user-agent") inStar = m[2].trim() === "*";
    else if (key === "disallow" && inStar && m[2].trim()) rules.push(m[2].trim().toLowerCase());
  }
  disallow = rules;
  return rules;
}

export async function isAllowed(url: string): Promise<boolean> {
  const p = decodeURIComponent(new URL(url).pathname).toLowerCase();
  return !(await robotsRules()).some((rule) => p.startsWith(rule));
}

/** Fetch raw text (e.g. sitemap) with caching under a fixed name. */
export async function fetchCachedText(url: string, cacheName: string): Promise<string> {
  const file = join(CACHE_DIR, cacheName);
  if (existsSync(file)) return readFileSync(file, "utf8");
  await throttle();
  const r = await fetch(url, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  const t = await r.text();
  writeFileSync(file, t);
  return t;
}

/** Fetch a page (or read it from cache). Throws on disallowed URLs, network errors and non-2xx. */
export async function getPage(url: string): Promise<CachedPage> {
  const u = new URL(url);
  const slug = pathSlug(u.pathname);
  const htmlFile = join(CACHE_DIR, `${slug}.html`);
  const metaFile = join(CACHE_DIR, `${slug}.meta.json`);
  if (existsSync(htmlFile) && existsSync(metaFile)) {
    const meta = JSON.parse(readFileSync(metaFile, "utf8"));
    if (meta.status >= 200 && meta.status < 300) {
      return { ...meta, html: readFileSync(htmlFile, "utf8"), fromCache: true };
    }
    throw new Error(`${url} -> cached HTTP ${meta.status}`);
  }
  if (!(await isAllowed(url))) throw new Error(`${url} -> disallowed by robots.txt`);
  await throttle();
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "text/html" }, redirect: "follow" });
  const html = await r.text();
  const meta = {
    url,
    finalUrl: r.url,
    status: r.status,
    lastModified: r.headers.get("last-modified") ?? undefined,
    contentType: r.headers.get("content-type") ?? undefined,
    fetchedAt: new Date().toISOString(),
  };
  // Cache every response (including errors) so a re-run never refetches it.
  writeFileSync(htmlFile, html);
  writeFileSync(metaFile, JSON.stringify(meta, null, 2));
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  return { ...meta, html, fromCache: false };
}
