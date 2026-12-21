/**
 * Smoke test for the BUILT extension scripts (no Firefox, no tricare.mil, no model calls).
 *
 *   npx tsx tools/build-ext/build.ts && npx tsx tools/build-ext/ext-smoke.ts
 *
 * Loads build/background.js + build/content.js into one Chromium page with a
 * stubbed `browser` API (in-memory runtime ports, storage.local, getURL,
 * openOptionsPage spy). `customElements` is nulled to mimic a Firefox content
 * script, so the plain-host fallback is exercised. Checks:
 *   1. no key       -> friendly card; its button calls runtime.openOptionsPage
 *   2. seeded cache -> answer rendered over the port with the cache badge (0 model calls)
 *   3. citation link in an older answer still targets that answer's chip after a 2nd question
 *   4. options page -> Save writes settings; "Clear answer cache" removes cache:* keys
 * openrouter.ai is blocked, so a fake key can never reach the network.
 */
import { chromium, type Page } from "playwright";
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { normTokens } from "../../packages/core/src/cache-guard.js";
import { demoAnswer } from "../../packages/widget/dev/replay-transport.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BUILD = join(ROOT, "apps", "extension", "build");
const OUT = join(ROOT, "docs", "ui", "widget-shots", "harness");
const FAKE = "https://assistant.local";
const Q1 = "How much is the TRICARE Prime enrollment fee for retirees?";
const Q2 = "What does TRICARE Select cost for retirees?";
mkdirSync(OUT, { recursive: true });

const manifest = JSON.parse(readFileSync(join(BUILD, "data", "manifest.json"), "utf8"));
const TYPES: Record<string, string> = { ".js": "text/javascript", ".json": "application/json", ".html": "text/html", ".css": "text/css", ".svg": "image/svg+xml" };

// In-page stub of the WebExtension API (string so no tsx helpers leak in).
const STUB = (seed: Record<string, unknown>) => `(() => {
  const store = ${JSON.stringify(seed)};
  window.__store = store;
  window.__optionsOpened = 0;
  const clone = (v) => v === undefined ? v : JSON.parse(JSON.stringify(v));
  const connectListeners = [];
  function makePort(name) {
    const msgL = [], discL = [];
    const port = { name, peer: null, closed: false,
      postMessage(m) { if (port.closed) throw new Error("port closed"); const c = clone(m); const p = port.peer; setTimeout(() => p._msgL.forEach((f) => f(c, p)), 0); },
      disconnect() { if (port.closed) return; port.closed = true; port.peer.closed = true; const p = port.peer; setTimeout(() => p._discL.forEach((f) => f(p)), 0); },
      onMessage: { addListener: (f) => msgL.push(f) },
      onDisconnect: { addListener: (f) => discL.push(f) },
      _msgL: msgL, _discL: discL };
    return port;
  }
  window.browser = {
    runtime: {
      connect(info) {
        const a = makePort(info && info.name), b = makePort(info && info.name);
        a.peer = b; b.peer = a;
        setTimeout(() => connectListeners.forEach((f) => f(b)), 0);
        return a;
      },
      onConnect: { addListener: (f) => connectListeners.push(f) },
      getURL: (p) => "${FAKE}/" + p.replace(/^\\//, ""),
      openOptionsPage: async () => { window.__optionsOpened++; },
    },
    storage: { local: {
      async get(keys) {
        if (keys == null) return clone(store);
        const ks = Array.isArray(keys) ? keys : [keys];
        const out = {}; for (const k of ks) if (k in store) out[k] = clone(store[k]); return out;
      },
      async set(items) { Object.assign(store, clone(items)); },
      async remove(keys) { for (const k of [].concat(keys)) delete store[k]; },
    } },
  };
  // Firefox content scripts see customElements === null: exercise the fallback host.
  try { Object.defineProperty(window, "customElements", { value: null, configurable: true }); } catch (e) {}
})();`;

const HARNESS = `<!doctype html><html><head><meta charset="utf-8"><title>ext smoke</title></head>
<body style="font-family:Arial;margin:0;height:1200px;background:#fff"><h1 style="color:#14377d;padding:20px">Fake tricare.mil page</h1></body></html>`;

function check(cond: unknown, msg: string) {
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${msg}`);
  if (!cond) process.exitCode = 1;
}

async function setup(page: Page) {
  await page.route(`${FAKE}/**`, (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/page.html") return route.fulfill({ status: 200, contentType: "text/html", body: HARNESS });
    const f = join(BUILD, p.slice(1));
    if (!existsSync(f)) return route.fulfill({ status: 404, body: "nf" });
    return route.fulfill({ status: 200, body: readFileSync(f), headers: { "content-type": TYPES[extname(f)] ?? "application/octet-stream" } });
  });
  await page.route("https://openrouter.ai/**", (r) => r.abort());
}

const host = `(document.querySelector('tricare-assistant') || document.getElementById('tricare-assistant'))`;

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => console.log("  [pageerror]", e.message));
    await setup(page);

    // ---- 1. no key -----------------------------------------------------
    await page.addInitScript(STUB({}));
    await page.goto(`${FAKE}/page.html`);
    await page.addScriptTag({ url: `${FAKE}/background.js` });
    await page.addScriptTag({ url: `${FAKE}/content.js` });
    const hostTag = await page.evaluate(`${host} && ${host}.tagName`);
    check(hostTag === "DIV", `content script mounted the fallback host (customElements=null): <${String(hostTag).toLowerCase()}>`);
    await page.locator(".launcher").click();
    await page.locator("textarea").fill(Q1);
    await page.locator("textarea").press("Enter");
    await page.locator(".error-card").waitFor({ timeout: 10000 });
    const noKeyText = await page.locator(".error-card").innerText();
    check(/OpenRouter key in the extension options/.test(noKeyText), "no-key card shows the friendly message");
    await page.screenshot({ path: join(OUT, "ext-no-key.png") });
    await page.getByRole("button", { name: "Open extension options" }).click();
    await page.waitForTimeout(100);
    check((await page.evaluate("window.__optionsOpened")) === 1, "options button -> runtime.openOptionsPage()");

    // ---- 2. cache hit over the port ------------------------------------
    const cached = { ...demoAnswer(), fromCache: undefined };
    const seed = {
      settings: { apiKey: "sk-test-not-real", model: "liquid/lfm-2.5-24b-a2b", filterMode: "score", maxRounds: 1 },
      [`cache:${manifest.version}`]: [
        { tokens: normTokens(Q1), answer: cached },
        { tokens: normTokens(Q2), answer: { ...cached, summary: "Second cached answer [1]." } },
      ],
    };
    const page2 = await ctx.newPage();
    page2.on("pageerror", (e) => console.log("  [pageerror]", e.message));
    await setup(page2);
    await page2.addInitScript(STUB(seed));
    await page2.goto(`${FAKE}/page.html`);
    await page2.addScriptTag({ url: `${FAKE}/background.js` });
    await page2.addScriptTag({ url: `${FAKE}/content.js` });
    await page2.locator(".launcher").click();
    await page2.locator("textarea").fill(Q1);
    await page2.locator("textarea").press("Enter");
    await page2.locator("article.card:not([aria-busy]) .stats").first().waitFor({ state: "attached", timeout: 15000 });
    check(await page2.locator(".badge.cache").count() === 1, "cached answer shows 'From cache — no model call' badge");
    const stats = await page2.locator(".stats").first().textContent() ?? "";
    check(/0 model calls/.test(stats), `stats line: "${stats}"`);
    await page2.locator("section.panel[role=dialog]").screenshot({ path: join(OUT, "ext-cache-hit.png") });

    // ---- 3. second question; [n] in the OLDER answer must still target its own chip ----
    // (cache hits don't add to memory, so Q2 is also a first turn and hits the cache)
    await page2.locator("textarea").fill(Q2);
    await page2.locator("textarea").press("Enter");
    await page2.locator("article.card:not([aria-busy]) .stats").nth(1).waitFor({ state: "attached", timeout: 15000 });
    const before = page2.url();
    await page2.locator("article.card").first().locator("sup.ref a").first().click();
    await page2.waitForTimeout(300);
    check(page2.url() === before, "clicking [1] in the first answer does not navigate away");
    const where = await page2.evaluate(`(() => { const r = ${host}.shadowRoot; const cards = [...r.querySelectorAll('article.card')];
      const f = r.querySelector('.src.flash'); return f ? cards.findIndex((c) => c.contains(f)) : -1; })()`);
    check(where === 0, `the highlighted chip is in the first answer (card index ${where})`);

    // ---- 4. options page ------------------------------------------------
    const page3 = await ctx.newPage();
    page3.on("pageerror", (e) => console.log("  [pageerror]", e.message));
    await setup(page3);
    await page3.addInitScript(STUB({ [`cache:${manifest.version}`]: [{ tokens: ["x", "y"], answer: cached }], "cache:old": [] }));
    await page3.goto(`${FAKE}/options.html`);
    await page3.waitForTimeout(300);
    const defaults = await page3.evaluate(`({ model: document.getElementById('model').value, rounds: document.getElementById('maxRounds').value,
      filter: document.querySelector('input[name=filterMode]:checked') && document.querySelector('input[name=filterMode]:checked').value })`) as Record<string, string>;
    console.log("  options defaults:", JSON.stringify(defaults));
    check(defaults.model && defaults.rounds && defaults.filter, "options page populated defaults from core DEFAULT_CONFIG");
    await page3.locator("#apiKey").fill("sk-test-not-real");
    await page3.locator("#model").selectOption("anthropic/claude-haiku-5.5");
    await page3.locator("input[name=filterMode][value=score]").check();
    await page3.locator("#maxRounds").fill("3");
    await page3.getByRole("button", { name: "Save settings" }).click();
    await page3.waitForTimeout(150);
    const saved = await page3.evaluate("window.__store.settings") as Record<string, unknown>;
    check(saved?.apiKey === "sk-test-not-real" && saved?.model === "anthropic/claude-haiku-5.5" && saved?.filterMode === "score" && saved?.maxRounds === 3, `Save writes settings (${JSON.stringify({ ...saved, apiKey: "***" })})`);
    await page3.getByRole("button", { name: "Clear answer cache" }).click();
    await page3.waitForTimeout(150);
    const keys = await page3.evaluate("Object.keys(window.__store)") as string[];
    check(!keys.some((k) => k.startsWith("cache:")) && keys.includes("settings"), `Clear cache removed all cache:* keys (left: ${keys.join(", ")})`);
    await page3.screenshot({ path: join(OUT, "ext-options.png") });

    // Amazon Bedrock provider: fields swap, settings saved
    check(await page3.locator("#brFields").isHidden(), "Bedrock fields hidden while OpenRouter is selected");
    await page3.locator("input[name=provider][value=bedrock]").check();
    check(await page3.locator("#brFields").isVisible() && await page3.locator("#orFields").isHidden(), "choosing Bedrock shows its fields and hides OpenRouter's");
    await page3.locator("#bedrockApiKey").fill("bedrock-test-not-real");
    await page3.locator("#bedrockRegion").selectOption("us-gov-west-1");
    await page3.getByRole("button", { name: "Save settings" }).click();
    await page3.waitForTimeout(150);
    const savedBr = await page3.evaluate("window.__store.settings") as Record<string, unknown>;
    check(savedBr?.provider === "bedrock" && savedBr?.bedrockApiKey === "bedrock-test-not-real" && savedBr?.bedrockRegion === "us-gov-west-1" && savedBr?.bedrockModel === "global.anthropic.claude-haiku-5-5",
      `Bedrock settings saved (${JSON.stringify({ provider: savedBr?.provider, region: savedBr?.bedrockRegion, model: savedBr?.bedrockModel })})`);
    await page3.screenshot({ path: join(OUT, "ext-options-bedrock.png") });
  } finally {
    await browser.close();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
