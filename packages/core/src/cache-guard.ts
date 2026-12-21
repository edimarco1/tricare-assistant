import type { Answer } from "./types.js";

// ---------------------------------------------------------------------------
// Answer cache ("semantic cache lite").
// Production: a shared server-side cache keyed by query embedding (cosine >= ~0.95)
// scoped per index version, so popular questions never hit the LLM.
// Prototype: per-browser cache keyed by a normalized token set; near-duplicates
// (Jaccard >= 0.85) count as hits. Invalidated whenever the index version changes.
// ---------------------------------------------------------------------------
export interface KV { get(k: string): Promise<unknown>; set(k: string, v: unknown): Promise<void> }

export class MemoryKV implements KV {
  private m = new Map<string, unknown>();
  async get(k: string) { return this.m.get(k); }
  async set(k: string, v: unknown) { this.m.set(k, v); }
}

const STOP = new Set("a an and are as at be but by can do does for from how i if in is it me my of on or so the to what when where which who why will with you your im hey hi pls please just like um uh ok okay thanks".split(" "));

export function normTokens(q: string): string[] {
  const t = q.toLowerCase()
    // keep facts that change the answer: "group a" must never collapse into "group"
    .replace(/\bgroup\s+([ab])\b/g, "group_$1")
    .replace(/\be-?(\d)\b/g, "e$1");
  return [...new Set(t.replace(/[^a-z0-9$_ ]+/g, " ").split(/\s+/).filter((x) => x && !STOP.has(x)))].sort();
}

// Words whose presence/absence changes WHICH answer is right. Near-duplicate matching must
// never paper over a difference in one of these (or in any number / year).
const DISCRIMINATING = new Set(("prime select remote overseas life tfl young adult tya reserve trs retired trr guard national " +
  "retiree retirees active duty adsm adfm family individual survivor survivors medicare dental vision pharmacy " +
  "home delivery retail generic brand network non deductible copay copayment enrollment fee fees cap catastrophic " +
  "group_a group_b child kid spouse wife husband daughter son baby newborn under over not no").split(" "));

export class AnswerCache {
  constructor(private kv: KV, private indexVersion: string, private threshold = 0.85) {}
  private async entries(): Promise<{ tokens: string[]; answer: Answer }[]> {
    return ((await this.kv.get(`cache:${this.indexVersion}`)) as any[]) ?? [];
  }
  async lookup(q: string): Promise<{ answer: Answer; key: string } | null> {
    const toks = normTokens(q);
    if (toks.length < 2) return null;
    for (const e of await this.entries()) {
      const inter = e.tokens.filter((t) => toks.includes(t)).length;
      const union = new Set([...e.tokens, ...toks]).size;
      if (!union || inter / union < this.threshold) continue;
      const diff = [...e.tokens.filter((t) => !toks.includes(t)), ...toks.filter((t) => !e.tokens.includes(t))];
      if (diff.some((t) => /\d/.test(t) || DISCRIMINATING.has(t))) continue; // e.g. Group A vs B, 2026 vs 2027, Prime vs Select
      return { answer: e.answer, key: e.tokens.join(" ") };
    }
    return null;
  }
  async store(q: string, answer: Answer) {
    if (answer.status !== "answered") return;
    const all = await this.entries();
    all.unshift({ tokens: normTokens(q), answer });
    await this.kv.set(`cache:${this.indexVersion}`, all.slice(0, 200));
  }
}

// ---------------------------------------------------------------------------
// Guardrails (client-side pre-filter; production repeats these server-side).
// ---------------------------------------------------------------------------
const PII: [RegExp, string][] = [
  [/\b\d{3}-\d{2}-\d{4}\b/g, "[SSN removed]"],
  [/\b\d{9}\b/g, "[ID number removed]"],
  [/\b\d{10}\b/g, "[DoD ID removed]"],
  [/\b[\w.+-]+@[\w-]+\.[\w.]+\b/g, "[email removed]"],
  [/\b\(?\d{3}\)?[-. ]\d{3}[-. ]\d{4}\b/g, "[phone removed]"],
];

export function redactPII(q: string): { text: string; redacted: boolean } {
  let text = q; let redacted = false;
  for (const [re, rep] of PII) { if (re.test(text)) { redacted = true; text = text.replace(re, rep); } re.lastIndex = 0; }
  return { text, redacted };
}

/** Questions only an authenticated system can answer -> canned redirect (still answer general part). */
export function accountSpecific(q: string): boolean {
  return /\b(status of my|my claim|claim status|my (enrollment|eligibility) status|my (deers|record)|my account|did my .* (go through|get approved)|my referral status|my prescription status)\b/i.test(q);
}

export const ACCOUNT_REDIRECT =
  "I can't see personal records. For your own claims, enrollment or referral status, sign in to milConnect (DEERS/enrollment) or your regional contractor's secure portal, or call the number on your TRICARE card.";

/** Crisis language -> stop and show crisis resources (no LLM). Stems are deliberately not
 *  closed with \b so "suicide", "suicidal", "overdosed" all match. */
export const EMERGENCY_RE = /\b(suicid|kill(ing)? myself|end my life|overdos|chest pains?\b|can'?t breathe|heart attack|having a stroke)/i;
/** Plain "emergency"/"ER" is usually a COVERAGE question ("ER copay?"): answer it, but prepend a short notice. */
export const EMERGENCY_MENTION_RE = /\b(emergenc|er (visit|copay|bill|trip)|the er\b)/i;
export const EMERGENCY_NOTE = "If this is an emergency, call 911 or go to the nearest emergency room.";
export const EMERGENCY_MSG =
  "If this is an emergency, call 911 or go to the nearest emergency room. For the Veterans/Military Crisis Line, dial 988 then press 1. TRICARE covers emergency care without a referral.";
