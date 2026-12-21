// Lightweight controlled vocabulary used to TAG chunks at index time and to
// BOOST results at query time. In production this would come from Sitecore
// taxonomy fields / content tags; here it's a rules-based approximation.

export const TAXONOMY: Record<string, RegExp> = {
  "plan:prime": /\bTRICARE Prime\b(?! Remote)|\bPrime enrollee/i,
  "plan:prime-remote": /\bPrime Remote\b/i,
  "plan:select": /\bTRICARE Select\b/i,
  "plan:tfl": /\bTRICARE For Life\b|\bTFL\b/i,
  "plan:trs": /\bTRICARE Reserve Select\b|\bTRS\b/,
  "plan:trr": /\bTRICARE Retired Reserve\b|\bTRR\b/,
  "plan:tyA": /\bTRICARE Young Adult\b|\bTYA\b/,
  "plan:usfhp": /\bUS Family Health Plan\b|\bUSFHP\b/i,
  "plan:overseas": /\bOverseas\b|\bTOP\b/,
  "plan:dental": /\bdental\b|\bADDP\b|\bTDP\b|\bFEDVIP\b/i,
  "bene:active-duty": /\bactive duty service member|\bADSM\b/i,
  "bene:adfm": /\bactive duty family member|\bADFM\b/i,
  "bene:retiree": /\bretire(e|es|d)\b/i,
  "bene:guard-reserve": /\bNational Guard\b|\bReserve\b/,
  "bene:medicare": /\bMedicare\b/i,
  "bene:survivor": /\bsurvivor/i,
  "group:a": /\bGroup A\b/,
  "group:b": /\bGroup B\b/,
  "topic:costs": /\benrollment fee|\bdeductible|\bcopayment|\bcost-share|\bcatastrophic cap|\bpremium|\$\d/i,
  "topic:pharmacy": /\bpharmac|\bprescription|\bhome delivery|\bformulary|\bdrug/i,
  "topic:enrollment": /\benroll|\bdisenroll|\bQLE\b|\bqualifying life event|\bopen season/i,
  "topic:eligibility": /\beligib/i,
  "topic:claims": /\bclaim/i,
  "topic:referrals": /\breferral|\bprior authorization|\bpre-authorization/i,
  "topic:mental-health": /\bmental health|\bbehavioral health/i,
  "topic:maternity": /\bpregnan|\bmaternity|\bnewborn|\bbirth\b/i,
  "topic:autism": /\bautism|\bABA\b|\bapplied behavior analysis/i,
  "topic:vision": /\bvision|\beye exam/i,
};

export function tagText(text: string): string[] {
  const tags: string[] = [];
  for (const [tag, re] of Object.entries(TAXONOMY)) if (re.test(text)) tags.push(tag);
  return tags;
}

/** Map loose user words to tags so the planner output (or raw question) can boost results. */
export function tagsForQuery(q: string): string[] {
  const t = tagText(q);
  const s = q.toLowerCase();
  if (/\bprime\b/.test(s) && !t.includes("plan:prime")) t.push("plan:prime");
  if (/\bselect\b/.test(s) && !t.includes("plan:select")) t.push("plan:select");
  if (/\bretir/.test(s) && !t.includes("bene:retiree")) t.push("bene:retiree");
  if (/\b(meds?|medications?|rx|pills?|scripts?)\b/.test(s)) t.push("topic:pharmacy");
  if (/\b(cost|costs|price|pay|fee|fees|how much|copay)\b/.test(s) && !t.includes("topic:costs")) t.push("topic:costs");
  if (/\b(baby|newborn|married|marriage|divorce|move|moving|pcs)\b/.test(s)) t.push("topic:enrollment");
  return [...new Set(t)];
}
