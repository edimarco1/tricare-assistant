import { BEDROCK_MODELS, BEDROCK_REGIONS, DEFAULT_SETTINGS, MODELS, loadSettings, type ExtSettings } from "./settings.js";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const form = $<HTMLFormElement>("form");
const key = $<HTMLInputElement>("apiKey");
const model = $<HTMLSelectElement>("model");
const rounds = $<HTMLInputElement>("maxRounds");
const roundsOut = $<HTMLOutputElement>("maxRoundsOut");
const status = $<HTMLElement>("status");
const brKey = $<HTMLInputElement>("bedrockApiKey");
const brRegion = $<HTMLSelectElement>("bedrockRegion");
const brModel = $<HTMLInputElement>("bedrockModel");
const providerRadios = () => form.elements.namedItem("provider") as RadioNodeList;

for (const r of BEDROCK_REGIONS) { const o = document.createElement("option"); o.value = o.textContent = r; brRegion.append(o); }
for (const m of BEDROCK_MODELS) { const o = document.createElement("option"); o.value = m.id; o.label = m.label; $("bedrockModels").append(o); }

function showProvider() {
  const br = providerRadios().value === "bedrock";
  $("brFields").hidden = !br;
  $("orFields").hidden = br;
}
form.addEventListener("change", (e) => { if ((e.target as HTMLInputElement).name === "provider") showProvider(); });

for (const m of MODELS) {
  const o = document.createElement("option");
  o.value = m.id; o.textContent = m.label;
  model.append(o);
}

function flash(msg: string) {
  status.textContent = msg;
  setTimeout(() => { if (status.textContent === msg) status.textContent = ""; }, 3000);
}

async function init() {
  const s = await loadSettings();
  key.value = s.apiKey;
  providerRadios().value = s.provider;
  brKey.value = s.bedrockApiKey;
  brRegion.value = s.bedrockRegion;
  brModel.value = s.bedrockModel;
  showProvider();
  if (![...model.options].some((o) => o.value === s.model)) {
    const o = document.createElement("option"); o.value = s.model; o.textContent = s.model; model.append(o);
  }
  model.value = s.model;
  (form.elements.namedItem("filterMode") as RadioNodeList).value = s.filterMode;
  rounds.value = String(s.maxRounds);
  roundsOut.value = String(s.maxRounds);
}

rounds.addEventListener("input", () => { roundsOut.value = rounds.value; });

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const s: ExtSettings = {
    ...DEFAULT_SETTINGS,
    provider: providerRadios().value === "bedrock" ? "bedrock" : "openrouter",
    apiKey: key.value.trim(),
    bedrockApiKey: brKey.value.trim(),
    bedrockRegion: brRegion.value,
    bedrockModel: brModel.value.trim() || DEFAULT_SETTINGS.bedrockModel,
    model: model.value,
    filterMode: (form.elements.namedItem("filterMode") as RadioNodeList).value === "score" ? "score" : "llm",
    maxRounds: Math.min(3, Math.max(1, Number(rounds.value) || DEFAULT_SETTINGS.maxRounds)),
  };
  await browser.storage.local.set({ settings: s });
  flash("Saved.");
});

$<HTMLButtonElement>("clearCache").addEventListener("click", async () => {
  const all = await browser.storage.local.get(null);
  const keys = Object.keys(all).filter((k) => k.startsWith("cache:"));
  if (keys.length) await browser.storage.local.remove(keys);
  flash(keys.length ? `Cleared ${keys.length} cache ${keys.length === 1 ? "store" : "stores"}.` : "The cache was already empty.");
});

void init();
