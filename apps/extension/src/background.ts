/**
 * Background event page (Firefox MV3 `background.scripts`).
 *
 * Plays the role of the production backend: it owns the search index (mock
 * search API), the LLM key, per-conversation memory and the answer cache. The
 * content script talks to it only through the port protocol in
 * packages/widget/src/transports/port-protocol.ts.
 *
 * Firefox may suspend an event page when idle, so nothing important lives in
 * module state except caches that can be rebuilt (the index is reloaded lazily
 * and settings are read on every ask). An open port does NOT keep it alive: the
 * content script sends a "ping" every 10 s while a question is in flight.
 */
import { answerQuestion, DEFAULT_CONFIG, type PipelineConfig } from "../../../packages/core/src/pipeline.js";
import { MockSearchApi } from "../../../packages/core/src/mock-search-api.js";
import { ConversationMemory } from "../../../packages/core/src/context.js";
import { AnswerCache, type KV } from "../../../packages/core/src/cache-guard.js";
import type { IndexChunk, IndexManifest } from "../../../packages/core/src/types.js";
import { bedrockFor, openRouterFor } from "../../../packages/widget/src/transports/in-page.js";
import { PORT_NAME, type ClientMsg, type ServerMsg } from "../../../packages/widget/src/transports/port-protocol.js";
import { loadSettings } from "./settings.js";

let indexP: Promise<{ search: MockSearchApi; manifest: IndexManifest }> | null = null;
function loadIndex() {
  indexP ??= (async () => {
    const [chunks, manifest] = await Promise.all([
      fetch(browser.runtime.getURL("data/chunks.json")).then((r) => r.json() as Promise<IndexChunk[]>),
      fetch(browser.runtime.getURL("data/manifest.json")).then((r) => r.json() as Promise<IndexManifest>),
    ]);
    return { search: new MockSearchApi(chunks, manifest, { latencyMs: [120, 350] }), manifest };
  })().catch((e) => { indexP = null; throw e; });
  return indexP;
}

/** AnswerCache storage: browser.storage.local (keys "cache:<indexVersion>"). */
const storageKV: KV = {
  async get(k) { return (await browser.storage.local.get(k))[k]; },
  async set(k, v) { await browser.storage.local.set({ [k]: v }); },
};

browser.runtime.onConnect.addListener((port) => {
  if (port.name !== PORT_NAME) return;
  const memory = new ConversationMemory();       // one conversation per tab/port
  const inflight = new Map<string, AbortController>();
  let alive = true;
  const post = (m: ServerMsg) => { if (alive) try { port.postMessage(m); } catch { alive = false; } };

  port.onDisconnect.addListener(() => {
    alive = false;
    for (const c of inflight.values()) c.abort();
    inflight.clear();
  });

  port.onMessage.addListener(async (m: ClientMsg) => {
    switch (m.type) {
      case "ping": return; // receiving it resets Firefox's idle timer
      case "openOptions": void browser.runtime.openOptionsPage(); return;
      case "reset":
        for (const c of inflight.values()) c.abort();
        inflight.clear();
        memory.clear();
        return;
      case "abort": {
        const ids = m.id ? [m.id] : [...inflight.keys()];
        for (const id of ids) { inflight.get(id)?.abort(); inflight.delete(id); }
        return;
      }
      case "ask": {
        const ctrl = new AbortController();
        inflight.set(m.id, ctrl);
        try {
          const settings = await loadSettings();
          const bedrock = settings.provider === "bedrock";
          if (bedrock ? !settings.bedrockApiKey : !settings.apiKey) {
            post({ type: "error", id: m.id, code: "no_key", message: `Set your ${bedrock ? "Amazon Bedrock API" : "OpenRouter"} key in the extension options.` });
            return;
          }
          const { search, manifest } = await loadIndex();
          // DEFAULT_CONFIG supplies maxTokensPerCall (7000: Liquid models spend thousands of hidden reasoning tokens)
          const cfg: PipelineConfig = bedrock
            // Bedrock: one model id for every step; escalation would need a second Bedrock model, so it's off.
            ? { ...DEFAULT_CONFIG, model: settings.bedrockModel, escalationModel: undefined, filterMode: settings.filterMode, maxRounds: settings.maxRounds }
            : { ...DEFAULT_CONFIG, model: settings.model, filterMode: settings.filterMode, maxRounds: settings.maxRounds };
          const answer = await answerQuestion(m.question, cfg, {
            llm: bedrock ? bedrockFor(settings.bedrockApiKey, settings.bedrockRegion) : openRouterFor(settings.apiKey),
            search,
            memory,
            cache: new AnswerCache(storageKV, manifest.version),
            signal: ctrl.signal,
            onEvent: (event) => { if (!ctrl.signal.aborted) post({ type: "event", id: m.id, event }); },
          });
          if (!ctrl.signal.aborted) post({ type: "answer", id: m.id, answer });
        } catch (e) {
          const err = e as Error;
          if (ctrl.signal.aborted || err?.name === "AbortError") post({ type: "error", id: m.id, code: "aborted", message: "Stopped" });
          else post({ type: "error", id: m.id, code: /401|auth/i.test(err?.message ?? "") ? "no_key" : "server", message: err?.message ?? String(e) });
        } finally {
          inflight.delete(m.id);
        }
      }
    }
  });
});
