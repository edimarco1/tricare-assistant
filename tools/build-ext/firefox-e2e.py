"""
Real-Firefox end-to-end test of the BUILT extension (not a simulation):
  headless Firefox + geckodriver (Selenium) -> install apps/extension/build as a
  TEMPORARY add-on -> set the OpenRouter key on the real options page -> open a
  live tricare.mil page -> click the launcher inside the content-script Shadow DOM
  -> ask a question -> wait for a cited answer -> screenshot.

Everything (profile, driver cache, screenshots) stays on D:.
  python tools/build-ext/firefox-e2e.py ["question"]
Env: E2E_MODEL=liquid/lfm-3-1.7b   seed a different default model in the test copy
     FF_IDLE_MS=8000               shorten Firefox's event-page idle timeout (default 30000)
                                   to prove the keep-alive holds the background open
"""
import json, os, re, sys, time, uuid, shutil, pathlib
from selenium import webdriver
from selenium.webdriver.firefox.options import Options
from selenium.webdriver.common.by import By

ROOT = pathlib.Path(__file__).resolve().parents[2]
BUILD = ROOT / "apps" / "extension" / "build"
TMP = pathlib.Path(os.environ.get("TRI_TMP", r"D:\w\tmp\tricare"))  # profile, driver cache, key-seeded test build
OUT = ROOT / "docs" / "ui" / "widget-shots" / "firefox"
os.environ.setdefault("SE_CACHE_PATH", str(TMP / "selenium"))  # geckodriver download -> D:
OUT.mkdir(parents=True, exist_ok=True)
QUESTION = sys.argv[1] if len(sys.argv) > 1 else "hey whats the prime enrollmnt fee for a retiree family in group b for 2027?"

key = re.search(r"OPENROUTER_API_KEY=(.+)", (ROOT / ".env").read_text()).group(1).strip()
manifest = json.loads((BUILD / "manifest.json").read_text())
ext_id = manifest["browser_specific_settings"]["gecko"]["id"]
ext_uuid = str(uuid.uuid4())

profile_dir = TMP / f"ff-profile-{int(time.time())}"
shutil.rmtree(profile_dir, ignore_errors=True)
profile_dir.mkdir(parents=True)

opts = Options()
opts.add_argument("-headless")
opts.add_argument("-no-remote")
os.environ["MOZ_NO_REMOTE"] = "1"
opts.add_argument("-profile"); opts.add_argument(str(profile_dir))
opts.set_preference("extensions.webextensions.uuids", json.dumps({ext_id: ext_uuid}))  # predictable moz-extension:// URL
if os.environ.get("FF_IDLE_MS"):
    opts.set_preference("extensions.background.idle.timeout", int(os.environ["FF_IDLE_MS"]))
opts.binary_location = os.environ.get("FIREFOX_BIN", r"C:\Program Files\Mozilla Firefox\firefox.exe")

# Test copy of the build with the key pre-seeded as the default setting (stays on D:, never committed).
TEST_BUILD = TMP / "ext-test-build"
shutil.rmtree(TEST_BUILD, ignore_errors=True)
shutil.copytree(BUILD, TEST_BUILD)
bg = (TEST_BUILD / "background.js").read_text(encoding="utf8")
assert 'apiKey: ""' in bg, "default apiKey literal not found in bundle"
bg = bg.replace('apiKey: ""', f'apiKey: {json.dumps(key)}', 1)
if os.environ.get("E2E_MODEL"):
    assert "model: DEFAULT_CONFIG.model" in bg
    bg = bg.replace("model: DEFAULT_CONFIG.model", f"model: {json.dumps(os.environ['E2E_MODEL'])}", 1)
(TEST_BUILD / "background.js").write_text(bg, encoding="utf8")

results = {}
driver = webdriver.Firefox(options=opts)
try:
    driver.set_window_size(1440, 900)
    # pass 1: the real build (no key) -> verifies injection, no-key card, options button
    addon = driver.install_addon(str(BUILD), temporary=True)
    results["installed"] = addon
    # ---- live page (Marionette may not navigate to moz-extension:// directly) ----
    driver.get("https://www.tricare.mil/Costs/HealthPlanCosts")
    page_handle = driver.current_window_handle
    for _ in range(30):  # let the page finish (it may bounce through a bot-check reload)
        if driver.execute_script("return document.readyState") == "complete" and driver.execute_script("return !!document.querySelector('h1')"): break
        time.sleep(0.5)
    time.sleep(1.5)
    host = None
    for _ in range(40):
        host = driver.execute_script("return !!(document.querySelector('tricare-assistant') || document.getElementById('tricare-assistant'))")
        if host: break
        time.sleep(0.25)
    results["widget_injected"] = bool(host)
    if not host:
        raise SystemExit("content script did not inject (host permission not granted?)")
    # Page JS cannot reach a content script's shadow root (good isolation), so drive the UI
    # through WebDriver's native shadow-root support instead.
    from selenium.webdriver.common.keys import Keys
    reloads = {"n": 0}
    def root():
        # tricare.mil can reload itself (bot-check cookie); wait for the content script to re-inject
        for _ in range(60):
            els = driver.find_elements(By.CSS_SELECTOR, "tricare-assistant, #tricare-assistant")
            if els: return els[0].shadow_root
            reloads["n"] += 1
            time.sleep(0.5)
        raise RuntimeError("widget host not present")
    def ask(q):
        r = root()
        ta = r.find_elements(By.CSS_SELECTOR, "textarea")
        expanded = r.find_element(By.CSS_SELECTOR, ".launcher").get_dom_attribute("aria-expanded") == "true"
        if not ta or not expanded:
            r.find_element(By.CSS_SELECTOR, ".launcher").click(); time.sleep(0.8)
            ta = root().find_elements(By.CSS_SELECTOR, "textarea")
        ta[0].clear(); ta[0].send_keys(q); ta[0].send_keys(Keys.ENTER)
    def last_card():
        cards = root().find_elements(By.CSS_SELECTOR, "article.card")
        if not cards: return None
        c = cards[-1]
        return {"busy": c.get_dom_attribute("aria-busy"), "text": c.text[:1500], "err": "error-card" in (c.get_dom_attribute("class") or "")}
    def wait_card(timeout=120, n_before=0):
        t0 = time.time()
        while time.time() - t0 < timeout:
            if len(root().find_elements(By.CSS_SELECTOR, "article.card")) > n_before:
                st = last_card()
                if st and st["busy"] != "true": return st, round(time.time() - t0, 1)
            time.sleep(1)
        return None, timeout
    root().find_element(By.CSS_SELECTOR, ".launcher").click()
    time.sleep(0.8)
    driver.save_screenshot(str(OUT / "01-open.png"))
    # 1) no key yet -> the widget must show the "set your key" card with an options button
    ask("test")
    st, _ = wait_card(30)
    results["no_key_card"] = bool(st and st["err"] and "key" in st["text"].lower())
    driver.save_screenshot(str(OUT / "02-no-key.png"))
    # 2) click "Open extension options" -> real options page opens in a new tab
    before = set(driver.window_handles)
    [b for b in root().find_elements(By.CSS_SELECTOR, "article.card button") if "options" in b.text.lower()][-1].click()
    for _ in range(20):
        new = set(driver.window_handles) - before
        if new: break
        time.sleep(0.25)
    results["options_tab_opened"] = bool(new)
    driver.switch_to.window(new.pop()); time.sleep(0.5)
    driver.close(); driver.switch_to.window(page_handle)
    # pass 2: swap in the key-seeded test copy, reload the page
    driver.uninstall_addon(addon)
    addon = driver.install_addon(str(TEST_BUILD), temporary=True)
    driver.get("https://www.tricare.mil/Costs/HealthPlanCosts")
    for _ in range(30):
        if driver.execute_script("return document.readyState") == "complete" and driver.execute_script("return !!document.querySelector('h1')"): break
        time.sleep(0.5)
    time.sleep(1.5)
    # 3) ask the real question
    n = len(root().find_elements(By.CSS_SELECTOR, "article.card"))
    ask(QUESTION)
    state, secs = wait_card(180, n)
    done = bool(state and not state["err"])
    results["answered"] = done
    results["host_waits"] = reloads["n"]
    results["seconds"] = secs
    results["model"] = os.environ.get("E2E_MODEL", "default")
    results["ff_idle_ms"] = os.environ.get("FF_IDLE_MS", "30000")
    results["answer_excerpt"] = (state or {}).get("text", "")[:900]
    driver.save_screenshot(str(OUT / "04-answer.png"))   # clean mode (debug off, the default)
    r = root()
    results["trace_hidden_by_default"] = not r.find_element(By.CSS_SELECTOR, "article.card:last-of-type details.trace").text.strip() != ""
    results["follow_ups"] = [b.text for b in r.find_elements(By.CSS_SELECTOR, "article.card:last-of-type .followups button")]
    r.find_element(By.CSS_SELECTOR, ".debug-toggle").click(); time.sleep(0.4)
    results["trace_shown_in_debug"] = root().find_element(By.CSS_SELECTOR, "article.card:last-of-type details.trace").text.strip() != ""
    driver.save_screenshot(str(OUT / "05-debug-on.png"))
finally:
    driver.quit()

(OUT / "result.json").write_text(json.dumps(results, indent=1))
print(json.dumps(results, indent=1))
ok = results.get("widget_injected") and results.get("answered") and "$960" in results.get("answer_excerpt", "")
print("E2E", "PASS" if ok else "CHECK")
