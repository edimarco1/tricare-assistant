/**
 * Dev-harness bundle (build/inpage.js). Exposes:
 *
 *   window.TricareAssistantDev.mount({ apiKey, model, chunksUrl, manifestUrl, ... })
 *
 * which mounts the widget with InPageTransport (core pipeline in the page).
 * For local testing and Playwright only: never ship a key to real visitors.
 */
import { MockSearchApi } from "../../core/src/mock-search-api.js";
import { AnswerCache, MemoryKV } from "../../core/src/cache-guard.js";
import type { IndexChunk, IndexManifest } from "../../core/src/types.js";
import { InPageTransport } from "../src/transports/in-page.js";
import { mountTricareAssistant } from "../src/element.js";
import { ReplayTransport } from "./replay-transport.js";
import type { Transport } from "../src/transport.js";

export interface DevMountOptions {
  apiKey?: string;
  model?: string;
  filterMode?: "llm" | "score";
  maxRounds?: number;
  chunksUrl?: string;
  manifestUrl?: string;
  /** Replay canned events instead of calling a model (styling work). */
  replay?: "answer" | "no_key" | "clarify" | "error" | "escalate";
  open?: boolean;
  pagePath?: string;
}

async function mount(o: DevMountOptions) {
  let transport: Transport;
  if (o.replay) {
    transport = new ReplayTransport(1, o.replay);
  } else {
    if (!o.chunksUrl || !o.manifestUrl) throw new Error("chunksUrl and manifestUrl are required");
    const [chunks, manifest] = await Promise.all([
      fetch(o.chunksUrl).then((r) => r.json() as Promise<IndexChunk[]>),
      fetch(o.manifestUrl).then((r) => r.json() as Promise<IndexManifest>),
    ]);
    const search = new MockSearchApi(chunks, manifest, { latencyMs: [120, 350] });
    transport = new InPageTransport({
      apiKey: o.apiKey,
      search,
      cache: new AnswerCache(new MemoryKV(), manifest.version),
      config: { ...(o.model ? { model: o.model } : {}), ...(o.filterMode ? { filterMode: o.filterMode } : {}), ...(o.maxRounds ? { maxRounds: o.maxRounds } : {}) },
    });
  }
  return mountTricareAssistant(transport, { open: o.open, pagePath: o.pagePath });
}

(globalThis as any).TricareAssistantDev = { mount };
