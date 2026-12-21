/**
 * Visual test for the widget (Playwright Chromium, headless).
 *
 *   npx tsx tools/build-ext/build.ts && npx tsx tools/build-ext/shot.ts
 *       Live: opens https://www.tricare.mil/Costs/HealthPlanCosts ONCE, injects the
 *       dev bundle (build/inpage.js) and the index from a fake origin
 *       (https://assistant.local/...), asks ONE real question, and saves
 *       screenshots to docs/ui/widget-shots/.
 *
 *   LOCAL=1 npx tsx tools/build-ext/shot.ts
 *       Offline: no tricare.mil load, no model calls. A harness page uses a captured
 *       site screenshot as the backdrop, mock back-to-top / feedback-tab elements,
 *       and the ReplayTransport. Shots go to docs/ui/widget-shots/harness/.
 *
 * Browser-side code is passed to page.evaluate as STRINGS so tsx's helpers
 * never leak into the page (see tools/ui-capture/capture.ts).
 */
import { chromium, type Page, type Route } from "playwright";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, extname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BUILD = join(ROOT, "apps", "extension", "build");
const LOCAL = !!process.env.LOCAL;
const OUT = join(ROOT, "docs", "ui", "widget-shots", ...(LOCAL ? ["harness"] : []), ...(process.env.TAG ? [process.env.TAG] : []));
const FAKE = "https://assistant.local";
const LIVE_URL = "https://www.tricare.mil/Costs/HealthPlanCosts";
const QUESTION = process.env.Q ?? "how much is the prime enrollment fee for a retiree";

mkdirSync(OUT, { recursive: true });
if (!existsSync(join(BUILD, "inpage.js"))) throw new Error("Run tools/build-ext/build.ts first");

function apiKey(): string {
  const env = readFileSync(join(ROOT, ".env"), "utf8");
  const m = env.match(/^OPENROUTER_API_KEY\s*=\s*"?([^"\r\n]+)"?/m);
  if (!m) throw new Error("OPENROUTER_API_KEY missing from .env");
  return m[1].trim();
}

const TYPES: Record<string, string> = { ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".html": "text/html" };

async function serveFake(route: Route) {
  const url = new URL(route.request().url());
  let file: string | null = null;
  if (url.pathname === "/inpage.js") file = join(BUILD, "inpage.js");
  else if (url.pathname.startsWith("/data/")) file = join(BUILD, "data", url.pathname.slice(6));
  else if (url.pathname.startsWith("/screens/")) file = join(ROOT, "docs", "ui", "screenshots", url.pathname.slice(9));
  if (url.pathname === "/harness.html") {
    return route.fulfill({ status: 200, contentType: "text/html", body: HARNESS });
  }
  if (!file || !existsSync(file)) return route.fulfill({ status: 404, body: "not found" });
  return route.fulfill({
    status: 200, body: readFileSync(file),
    headers: { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "access-control-allow-origin": "*", "cache-control": "no-store" },
  });
}

// Offline stand-in for a tricare.mil content page (backdrop = captured screenshot).
const HARNESS = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
 body{margin:0;font-family:"Arial Narrow",Arial,sans-serif;background:#fff}
 .bg{display:block;width:100%;height:auto}
 #myBtn{position:fixed;right:144px;bottom:40px;width:60px;height:60px;border-radius:50%;border:0;background:#14377d;color:#fff;z-index:99;font:700 13px Arial}
 #TouchPointHolderB{position:fixed;right:0;top:calc(50% - 77px);width:43px;height:155px;background:#c0560f;color:#fff;z-index:2000000000;writing-mode:vertical-rl;transform:rotate(180deg);display:grid;place-items:center;font:700 14px Arial;border-radius:0 6px 6px 0}
 @media (max-width:480px){#myBtn{right:39px}}
</style></head><body>
<img class="bg" id="bg" src="${FAKE}/screens/costs-1440.png" alt="">
<button id="myBtn">Top</button><div id="TouchPointHolderB">Give Feedback</div>
</body></html>`;

async function shot(page: Page, name: string, clipPanel = false) {
  const path = join(OUT, name);
  if (clipPanel) await page.locator("section.panel[role=dialog]").screenshot({ path });
  else await page.screenshot({ path });
  console.log("  saved", path.replace(ROOT, "").replace(/\\/g, "/"));
}

async function mount(page: Page, opts: Record<string, unknown>) {
  await page.addScriptTag({ url: `${FAKE}/inpage.js` });
  // key is passed as a JSON literal inside the expression; it is never logged
  await page.evaluate(`window.TricareAssistantDev.mount(${JSON.stringify({ chunksUrl: `${FAKE}/data/chunks.json`, manifestUrl: `${FAKE}/data/manifest.json`, ...opts })}).then(() => true)`);
  await page.locator(".launcher").waitFor({ state: "visible", timeout: 10000 });
}

async function waitAnswer(page: Page, timeout: number) {
  await page.locator("article.card:not([aria-busy]) .stats, article.card.error-card, .note").last().waitFor({ timeout });
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, bypassCSP: true, deviceScaleFactor: 1 });
    await context.route(`${FAKE}/**`, serveFake);
    const page = await context.newPage();
    page.on("pageerror", (e) => console.log("  [pageerror]", e.message));
    page.on("console", (m) => { if (m.type() === "error") console.log("  [console]", m.text().slice(0, 200)); });

    if (LOCAL) {
      await page.goto(`${FAKE}/harness.html`, { waitUntil: "load" });
      await mount(page, { replay: process.env.SCENARIO ?? "answer", pagePath: "/Costs/HealthPlanCosts" });
      await page.evaluate("window.scrollTo(0, 400)");
    } else {
      console.log("loading", LIVE_URL);
      await page.goto(LIVE_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
      await page.waitForLoadState("load", { timeout: 30000 }).catch(() => {});
      const probe = await page.evaluate(`(() => { const n = (f) => typeof f === "function" && /\[native code\]/.test(Function.prototype.toString.call(f));
        return { Symbol: n(window.Symbol), symIter: typeof Symbol.iterator, Set: n(window.Set), SetIter: !!(window.Set && window.Set.prototype[Symbol.iterator]), Map: n(window.Map), ArrayFrom: n(Array.from), Promise: n(window.Promise), fetch: n(window.fetch) }; })()`);
      console.log("  page globals native?", JSON.stringify(probe));
      await mount(page, { apiKey: apiKey() });
      // scroll so the site's back-to-top button is visible (collision check)
      await page.evaluate("window.scrollTo(0, 500)");
      await page.waitForTimeout(800);
    }

    await page.locator(".launcher").hover();
    await page.waitForTimeout(250);
    await shot(page, "01-launcher-closed.png");

    await page.locator(".launcher").click();
    await page.waitForTimeout(300);
    const focused = await page.evaluate("(() => { const h = document.querySelector('tricare-assistant') || document.getElementById('tricare-assistant'); return h && h.shadowRoot.activeElement ? h.shadowRoot.activeElement.tagName : null })()");
    console.log("  focus after open:", focused);
    await shot(page, "02-open-starters.png");

    await page.locator("textarea").fill(QUESTION);
    await page.locator("textarea").press("Enter");
    await page.waitForTimeout(LOCAL ? 1500 : 6000);
    await shot(page, "03-running-trace.png");

    const t0 = Date.now();
    await waitAnswer(page, LOCAL ? 30000 : 120000);
    console.log(`  answer after ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    await page.waitForTimeout(400);
    const stats = await page.locator(".stats").last().textContent().catch(() => null);
    console.log("  stats:", stats);
    await shot(page, "04-answer.png");
    await shot(page, "04b-answer-panel.png", true);
    await page.locator("article.card .stats").last().scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(250);
    await shot(page, "04c-answer-sources.png", true);

    // expanded trace
    await page.locator("details.trace > summary").last().click();
    await page.locator("details.trace").last().scrollIntoViewIfNeeded();
    await page.waitForTimeout(250);
    await shot(page, "05-answer-trace-expanded.png", true);
    // full answer text for the record
    const card = await page.locator("article.card").last().innerText();
    writeFileSync(join(OUT, "answer.txt"), card);

    // Escape closes and returns focus to the launcher
    await page.keyboard.press("Escape");
    const back = await page.evaluate("(() => { const h = document.querySelector('tricare-assistant') || document.getElementById('tricare-assistant'); const a = h && h.shadowRoot.activeElement; return a ? a.className : null })()");
    console.log("  focus after Esc:", back);

    // mobile: resize (no reload)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    await shot(page, "06-mobile-launcher.png");
    await page.locator(".launcher").click();
    await page.waitForTimeout(400);
    // show the answer from the top (trace collapsed)
    await page.evaluate(`(() => { const h = document.querySelector('tricare-assistant') || document.getElementById('tricare-assistant');
      const r = h.shadowRoot; r.querySelectorAll('details.trace').forEach((d) => { d.open = false; });
      const u = r.querySelector('.msg-user'); const log = r.querySelector('.log'); log.style.scrollBehavior = 'auto'; log.scrollTop = u.offsetTop - log.offsetTop - 12; })()`);
    await page.waitForTimeout(200);
    await shot(page, "07-mobile-open.png");
    await page.locator("button[aria-label='New chat']").click();
    await page.waitForTimeout(300);
    await shot(page, "08-mobile-starters.png");
  } finally {
    await browser.close();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
