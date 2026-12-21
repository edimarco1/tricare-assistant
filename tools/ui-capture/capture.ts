/**
 * Capture tricare.mil visual design: screenshots + computed styles.
 * Run: npx tsx tools/ui-capture/capture.ts
 *
 * Politeness budget: 1 sitemap fetch + 4 page navigations (the 390px
 * screenshots reuse an already-loaded page by resizing the viewport).
 *
 * Re-run a subset and merge into the existing JSON:
 *   ONLY=costs,pharmacy npx tsx tools/ui-capture/capture.ts
 *
 * NOTE: browser-side code is passed to page.evaluate as a string so that
 * tsx/esbuild's `__name` helpers never leak into the page context.
 */
import { chromium, type Browser, type Page } from "playwright";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const OUT_DIR = join(ROOT, "docs", "ui");
const SHOT_DIR = join(OUT_DIR, "screenshots");
const BASE = "https://www.tricare.mil";

const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };

const FALLBACKS = {
  plan: `${BASE}/Plans/HealthPlans/Prime`,
  costs: `${BASE}/Costs/HealthPlanCosts`,
  pharmacy: `${BASE}/CoveredServices/Pharmacy`,
};

let pageLoads = 0;

async function pickUrls(browser: Browser): Promise<Record<string, string>> {
  const ctx = await browser.newContext();
  try {
    pageLoads++;
    const res = await ctx.request.get(`${BASE}/sitemap.xml`, { timeout: 30000 });
    const xml = await res.text();
    const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1]);
    const find = (re: RegExp, prefer?: RegExp) => {
      const hits = locs.filter((u) => re.test(u));
      return (prefer && hits.find((u) => prefer.test(u))) || hits[0];
    };
    return {
      plan: find(/\/Plans\/HealthPlans\/Prime\/?$/i) ?? find(/\/Plans\/HealthPlans\//i) ?? FALLBACKS.plan,
      costs: find(/\/Costs\/[^/]+\/?$/i, /HealthPlanCosts/i) ?? FALLBACKS.costs,
      pharmacy: find(/\/CoveredServices\/Pharmacy\/?$/i) ?? find(/\/CoveredServices\/Pharmacy\//i) ?? FALLBACKS.pharmacy,
      _sitemapCount: String(locs.length),
    };
  } catch (e) {
    console.warn("sitemap fetch failed, using fallbacks:", (e as Error).message);
    return { ...FALLBACKS };
  } finally {
    await ctx.close();
  }
}

/** Browser-side extraction, as a string expression. */
const EXTRACT = String.raw`(() => {
  const cs = (el) => el ? getComputedStyle(el) : null;
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const desc = (el) => { if (!el) return null; let d = el.tagName.toLowerCase(); if (el.id) d += '#' + el.id; const c = (el.getAttribute && el.getAttribute('class') || '').trim(); if (c) d += '.' + c.split(/\s+/).slice(0,4).join('.'); return d; };
  const pick = (el, props) => { if (!el) return null; const s = getComputedStyle(el); const o = { selector: desc(el), text: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 60) }; for (const p of props) o[p] = s.getPropertyValue(p); return o; };
  const TYPO = ['font-family','font-size','font-weight','line-height','color','letter-spacing','text-transform'];
  const BOX = ['background-color','background-image','color','border-top','border-bottom','border-left','border-radius','padding','font-family','font-size','font-weight','text-transform','box-shadow','height','line-height','text-decoration-line'];
  const first = (sels) => { for (const s of sels) { const els = [...document.querySelectorAll(s)].filter(vis); if (els.length) return els[0]; } return null; };

  const out = { url: location.href, title: document.title };
  out.html = pick(document.documentElement, ['font-size','background-color']);
  out.body = pick(document.body, [...TYPO, 'background-color']);
  out.headings = {};
  for (const h of ['h1','h2','h3','h4']) { const el = first([h]); out.headings[h] = pick(el, [...TYPO, 'margin-bottom','border-bottom']); }

  const main = document.querySelector('main, #main, [role=main], #content, .content') || document.body;
  const contentLinks = [...main.querySelectorAll('p a[href], li a[href]')].filter(vis);
  out.link = pick(contentLinks[0] || first(['a[href]']), [...TYPO, 'text-decoration-line','text-decoration-color','text-underline-offset']);

  // header / nav / footer
  const header = first(['header', '[role=banner]', '#header', '.header']);
  out.header = pick(header, BOX);
  out.headerChildren = header ? [...header.querySelectorAll('*')].filter(vis).map(e => ({ sel: desc(e), bg: getComputedStyle(e).backgroundColor, h: Math.round(e.getBoundingClientRect().height) })).filter(x => x.bg !== 'rgba(0, 0, 0, 0)' && x.bg !== 'transparent').slice(0, 15) : [];
  const nav = first(['nav[aria-label*=ain i]', 'header nav', 'nav', '[role=navigation]']);
  out.nav = pick(nav, BOX);
  const navLink = nav ? [...nav.querySelectorAll('a, button')].find(vis) : null;
  out.navLink = pick(navLink, [...TYPO, 'background-color','padding','border-bottom']);
  const footer = first(['footer', '[role=contentinfo]', '#footer', '.footer']);
  out.footer = pick(footer, BOX);
  out.footerChildren = footer ? [...footer.querySelectorAll('*')].filter(vis).map(e => ({ sel: desc(e), bg: getComputedStyle(e).backgroundColor, color: getComputedStyle(e).color })).filter(x => x.bg !== 'rgba(0, 0, 0, 0)').slice(0, 10) : [];
  const footerLink = footer ? [...footer.querySelectorAll('a')].find(vis) : null;
  out.footerLink = pick(footerLink, TYPO);

  // buttons & CTAs
  const btnCands = [...document.querySelectorAll('button, a.btn, a[class*=btn], a[class*=button], input[type=submit], input[type=button], [role=button]')].filter(vis);
  const ctaCands = [...document.querySelectorAll('a, button')].filter(vis).filter(e => /find a doctor|find a provider|compare|sign up|log ?in|enroll|get started|learn more|view|search/i.test((e.innerText || e.getAttribute('aria-label') || '').trim()) && (e.innerText || '').trim().length < 40);
  const seen = new Set();
  out.buttons = [...btnCands, ...ctaCands].filter(e => { if (seen.has(e)) return false; seen.add(e); return true; }).slice(0, 25).map(e => pick(e, BOX));
  out.ctaButtons = ctaCands.filter(e => { const s = getComputedStyle(e); return s.backgroundColor !== 'rgba(0, 0, 0, 0)' || parseFloat(s.borderTopWidth) > 0; }).slice(0, 10).map(e => pick(e, BOX));

  // search input
  const input = first(['input[type=search]', 'input[name*=search i]', 'input[id*=search i]', 'input[placeholder*=earch i]', 'input[type=text]']);
  out.searchInput = pick(input, [...BOX, 'outline']);
  out.searchInputPlaceholder = input ? input.getAttribute('placeholder') : null;
  const sbtn = input && input.form ? [...input.form.querySelectorAll('button, input[type=submit]')].find(vis) : null;
  out.searchButton = pick(sbtn, BOX);

  // cards / panels with shadow or radius
  const boxy = [...document.querySelectorAll('div, section, article, li, a')].filter(vis).map(e => ({ e, s: getComputedStyle(e) }));
  out.shadows = {}; out.radii = {};
  for (const { e, s } of boxy) {
    if (s.boxShadow && s.boxShadow !== 'none') out.shadows[s.boxShadow] = (out.shadows[s.boxShadow] || []).concat(desc(e)).slice(0, 3);
    if (s.borderRadius && s.borderRadius !== '0px') out.radii[s.borderRadius] = (out.radii[s.borderRadius] || []).concat(desc(e)).slice(0, 3);
  }

  // colour frequency (text + bg + borders) across visible elements
  const freq = { color: {}, background: {}, border: {} };
  for (const { s } of boxy.concat([...document.querySelectorAll('p,span,h1,h2,h3,h4,button,a,strong')].filter(vis).map(e => ({ e, s: getComputedStyle(e) })))) {
    freq.color[s.color] = (freq.color[s.color] || 0) + 1;
    if (s.backgroundColor !== 'rgba(0, 0, 0, 0)') freq.background[s.backgroundColor] = (freq.background[s.backgroundColor] || 0) + 1;
    if (parseFloat(s.borderTopWidth) > 0 && s.borderTopStyle !== 'none') freq.border[s.borderTopColor] = (freq.border[s.borderTopColor] || 0) + 1;
  }
  const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 15);
  out.colorFrequency = { color: top(freq.color), background: top(freq.background), border: top(freq.border) };

  // CSS custom properties on :root, if any
  const rootVars = {};
  for (const sheet of [...document.styleSheets]) { let rules; try { rules = sheet.cssRules; } catch { continue; } for (const r of [...rules]) { if (r.selectorText === ':root' && r.style) { for (const p of [...r.style]) if (p.startsWith('--')) rootVars[p] = r.style.getPropertyValue(p).trim(); } } }
  out.rootCustomProperties = rootVars;

  // fixed / sticky elements + z-index
  const all = [...document.querySelectorAll('body *')];
  let maxZ = { z: 0, sel: null };
  const fixed = [];
  const W = innerWidth, H = innerHeight;
  for (const e of all) {
    const s = getComputedStyle(e);
    const z = parseInt(s.zIndex, 10);
    if (!isNaN(z) && z > maxZ.z) maxZ = { z, sel: desc(e) };
    if (s.position === 'fixed' || s.position === 'sticky') {
      const r = e.getBoundingClientRect();
      fixed.push({ sel: desc(e), position: s.position, zIndex: s.zIndex, display: s.display, visibility: s.visibility, opacity: s.opacity,
        rect: { top: Math.round(r.top), left: Math.round(r.left), width: Math.round(r.width), height: Math.round(r.height) },
        right: s.right, bottom: s.bottom, distRight: Math.round(W - r.right), distBottom: Math.round(H - r.bottom),
        inBottomRight: r.width > 0 && r.height > 0 && r.right > W * 0.6 && r.bottom > H * 0.6,
        text: (e.innerText || e.getAttribute('aria-label') || '').trim().slice(0, 60) });
    }
  }
  out.maxZIndex = maxZ;
  out.fixedOrSticky = fixed;
  out.viewport = { W, H };
  return out;
})()`;

const HOVER_FOCUS = String.raw`(() => {
  const main = document.querySelector('main, #main, [role=main], #content') || document.body;
  const a = [...main.querySelectorAll('p a[href], li a[href]')].find(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.top > 0 && r.top < innerHeight; });
  if (a) a.setAttribute('data-capture-link', '1');
  return !!a;
})()`;

async function readEl(page: Page, sel: string, props: string[]) {
  return page.evaluate(
    `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const s = getComputedStyle(el); const o = { tag: el.tagName, cls: el.className && String(el.className).slice(0,80), text: (el.innerText||el.value||'').trim().slice(0,50) }; for (const p of ${JSON.stringify(props)}) o[p] = s.getPropertyValue(p); return o; })()`
  );
}

async function hoverAndFocus(page: Page) {
  const result: Record<string, unknown> = {};
  try {
    const has = await page.evaluate(HOVER_FOCUS);
    if (has) {
      const sel = "[data-capture-link]";
      result.linkBefore = await readEl(page, sel, ["color", "text-decoration-line", "background-color"]);
      await page.hover(sel, { timeout: 5000 });
      await page.waitForTimeout(400);
      result.linkHover = await readEl(page, sel, ["color", "text-decoration-line", "background-color"]);
      await page.mouse.move(0, 0);
    }
  } catch (e) {
    result.hoverError = (e as Error).message;
  }
  // Primary button hover: first visible button-ish element with a background
  try {
    const marked = await page.evaluate(String.raw`(() => {
      const c = [...document.querySelectorAll('button, a.btn, a[class*=btn], a[class*=button], input[type=submit]')].find(e => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 30 && r.top > 0 && r.top < innerHeight && s.backgroundColor !== 'rgba(0, 0, 0, 0)'; });
      if (c) c.setAttribute('data-capture-btn', '1'); return !!c; })()`);
    if (marked) {
      const sel = "[data-capture-btn]";
      result.buttonBefore = await readEl(page, sel, ["background-color", "color", "border-top", "border-radius"]);
      await page.hover(sel, { timeout: 5000 });
      await page.waitForTimeout(400);
      result.buttonHover = await readEl(page, sel, ["background-color", "color", "border-top", "border-radius"]);
      await page.mouse.move(0, 0);
    }
  } catch (e) {
    result.buttonHoverError = (e as Error).message;
  }
  // Focus: real keyboard focus (triggers :focus-visible) via Tab presses.
  try {
    const focusSamples = [];
    await page.evaluate("document.activeElement && document.activeElement.blur && document.activeElement.blur()");
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press("Tab");
      await page.waitForTimeout(150);
      focusSamples.push(
        await page.evaluate(String.raw`(() => { const el = document.activeElement; if (!el || el === document.body) return null; const s = getComputedStyle(el); return { tag: el.tagName, cls: String(el.className).slice(0,80), text: (el.innerText||el.getAttribute('aria-label')||'').trim().slice(0,40), outline: s.outline, outlineOffset: s.outlineOffset, boxShadow: s.boxShadow, background: s.backgroundColor, color: s.color, focusVisible: el.matches(':focus-visible') }; })()`)
      );
    }
    result.keyboardFocus = focusSamples;
    // Programmatic focus on the content link and the search input
    result.programmaticFocus = await page.evaluate(String.raw`(() => { const res = []; for (const sel of ['[data-capture-link]', 'input[type=search], input[name*=search i], input[id*=search i], input[type=text]']) { const el = document.querySelector(sel); if (!el) continue; el.focus({ preventScroll: true }); const s = getComputedStyle(el); res.push({ sel, outline: s.outline, outlineOffset: s.outlineOffset, boxShadow: s.boxShadow, borderTop: s.borderTop, focusVisible: el.matches(':focus-visible') }); el.blur(); } return res; })()`);
  } catch (e) {
    result.focusError = (e as Error).message;
  }
  return result;
}

async function capturePage(page: Page, name: string, url: string, mobileToo: boolean) {
  pageLoads++;
  console.log(`[${pageLoads}] ${name}: ${url}`);
  await page.setViewportSize(DESKTOP);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(1500);

  const data: Record<string, unknown> = { name, requestedUrl: url };
  data.desktopTop = await page.evaluate(EXTRACT);
  data.interaction = await hoverAndFocus(page);

  // Scroll to bottom (back-to-top buttons usually appear only after scrolling)
  await page.evaluate("window.scrollTo(0, document.body.scrollHeight)");
  await page.waitForTimeout(1200);
  const bottom = (await page.evaluate(EXTRACT)) as Record<string, unknown>;
  data.desktopScrolled = { fixedOrSticky: bottom.fixedOrSticky, maxZIndex: bottom.maxZIndex };
  await page.evaluate("window.scrollTo(0, 0)");
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(SHOT_DIR, `${name}-1440.png`), fullPage: true });

  if (mobileToo) {
    await page.setViewportSize(MOBILE);
    await page.waitForTimeout(1500);
    const m = (await page.evaluate(EXTRACT)) as Record<string, unknown>;
    await page.evaluate("window.scrollTo(0, document.body.scrollHeight)");
    await page.waitForTimeout(1200);
    const mb = (await page.evaluate(EXTRACT)) as Record<string, unknown>;
    data.mobile = { header: m.header, nav: m.nav, body: m.body, headings: m.headings, buttons: m.buttons, searchInput: m.searchInput, fixedOrSticky: m.fixedOrSticky, fixedOrStickyScrolled: mb.fixedOrSticky, maxZIndex: mb.maxZIndex };
    await page.evaluate("window.scrollTo(0, 0)");
    await page.waitForTimeout(500);
    await page.screenshot({ path: join(SHOT_DIR, `${name}-390.png`), fullPage: true });
  }
  return data;
}

async function main() {
  mkdirSync(SHOT_DIR, { recursive: true });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({ headless: true });
    const urls = await pickUrls(browser);
    const context = await browser.newContext({ viewport: DESKTOP, locale: "en-US" });
    const page = await context.newPage();
    const pages: unknown[] = [];
    const plan: Array<[string, string, boolean]> = [
      ["home", `${BASE}/`, true],
      ["plan-prime", urls.plan, true],
      ["costs", urls.costs, false],
      ["pharmacy", urls.pharmacy, false],
    ];
    const only = process.env.ONLY ? new Set(process.env.ONLY.split(",")) : null;
    for (const [name, url, mobile] of plan.filter(([n]) => !only || only.has(n))) {
      try {
        pages.push(await capturePage(page, name, url, mobile));
      } catch (e) {
        console.error(`failed ${name}:`, (e as Error).message);
        pages.push({ name, requestedUrl: url, error: (e as Error).message });
      }
    }
    const jsonPath = join(OUT_DIR, "computed-styles.json");
    if (only && existsSync(jsonPath)) {
      // merge: keep previously captured pages that were not re-run
      const prev = JSON.parse(readFileSync(jsonPath, "utf8"));
      const fresh = new Map((pages as Array<{ name: string }>).map((p) => [p.name, p]));
      const merged = plan.map(([n]) => fresh.get(n) ?? prev.pages.find((p: { name: string }) => p.name === n)).filter(Boolean);
      pages.length = 0;
      pages.push(...merged);
    }
    const out = { capturedAt: new Date().toISOString(), userAgent: await page.evaluate("navigator.userAgent"), pageLoads, urls, pages };
    writeFileSync(jsonPath, JSON.stringify(out, null, 2));
    console.log(`wrote computed-styles.json (${pageLoads} loads)`);
  } finally {
    if (browser) await browser.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
