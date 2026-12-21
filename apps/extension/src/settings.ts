import { DEFAULT_CONFIG } from "../../../packages/core/src/pipeline.js";

/** Extension settings, stored in browser.storage.local under "settings". */
export type Provider = "openrouter" | "bedrock";

export interface ExtSettings {
  provider: Provider;
  apiKey: string;              // OpenRouter key
  bedrockApiKey: string;       // Amazon Bedrock API key (Bearer token)
  bedrockRegion: string;
  bedrockModel: string;        // Bedrock model or inference-profile id
  model: string;
  filterMode: "llm" | "score";
  maxRounds: number;
}

export const MODELS = [
  { id: "anthropic/claude-haiku-5.5", label: "Claude Haiku 5.5 (default: measured cheapest per answer, fastest, most accurate)" },
  { id: "liquid/lfm-3-1.7b", label: "Liquid LFM 3 1.7B (tiny model; ~20s, escalates to Haiku on failure)" },
  { id: "liquid/lfm-2.5-24b-a2b", label: "Liquid LFM 2.5 24B-A2B (~20-30s, escalates to Haiku on failure)" },
];

/** Regions listed in manifest host_permissions (US commercial + GovCloud). */
export const BEDROCK_REGIONS = ["us-east-1", "us-east-2", "us-west-2", "us-gov-west-1", "us-gov-east-1"];

export const BEDROCK_MODELS = [
  { id: "global.anthropic.claude-haiku-5-5", label: "Claude Haiku 5.5 (global cross-Region profile)" },
  { id: "us.anthropic.claude-haiku-5-5", label: "Claude Haiku 5.5 (US-only profile: data stays in US Regions)" },
  { id: "us.anthropic.claude-sonnet-5-5", label: "Claude Sonnet 5.5 (US profile; stronger, ~20x the cost)" },
];

/** Defaults follow core's DEFAULT_CONFIG so the demo config is set in one place. */
export const DEFAULT_SETTINGS: ExtSettings = {
  provider: "openrouter", bedrockApiKey: "", bedrockRegion: "us-east-1", bedrockModel: BEDROCK_MODELS[0].id,
  apiKey: "", model: DEFAULT_CONFIG.model, filterMode: DEFAULT_CONFIG.filterMode, maxRounds: DEFAULT_CONFIG.maxRounds };

export async function loadSettings(): Promise<ExtSettings> {
  const { settings } = await browser.storage.local.get("settings");
  const s = { ...DEFAULT_SETTINGS, ...(settings ?? {}) } as ExtSettings;
  s.maxRounds = Math.min(3, Math.max(1, Number(s.maxRounds) || DEFAULT_SETTINGS.maxRounds));
  if (s.provider !== "bedrock") s.provider = "openrouter";
  if (!BEDROCK_REGIONS.includes(s.bedrockRegion)) s.bedrockRegion = DEFAULT_SETTINGS.bedrockRegion;
  if (s.filterMode !== "score" && s.filterMode !== "llm") s.filterMode = DEFAULT_SETTINGS.filterMode;
  return s;
}
