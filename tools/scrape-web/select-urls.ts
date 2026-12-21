// Select a focused set of tricare.mil URLs for beneficiary Q&A from the public sitemap.
// Usage: npx tsx tools/scrape-web/select-urls.ts   (writes tools/scrape-web/urls.txt)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as cheerio from "cheerio";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_DIR, fetchCachedText, getPage, isAllowed, ORIGIN, pathSlug } from "./fetch.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Paths we never want: logins/portals, search, news archives, media, interactive tools, Sitecore link redirects. */
const EXCLUDE: [RegExp, string][] = [
  [/\/~\//, "Sitecore link.aspx redirect stubs (not real pages)"],
  [/SecureLogin|SecurePatientPortal|Login/i, "login / secure portal"],
  [/Search/i, "search pages"],
  [/BenefitUpdates|Archive|News|MediaCenter|Press/i, "news / press / media archives"],
  // (/Costs/Compare looks like a tool but is the server-rendered tabbed cost table the /Costs hub links to; keep it.)
  // (/Plans itself renders the JS Plan Finder wizard, not prose.)
  [/PlanFinder|ComparePlans$|^\/Plans$/i, "interactive tools (need JS input)"],
  // Trimming to keep the set focused (~250): narrow or duplicative sub-pages.
  [/\/Resources$|\/Resources\/|NGR_Resources|SNResources/i, "trim: resource link lists"],
  [/^\/LifeEvents\/Medicare\/|\/DetailedSteps(Drugs)?$/i,
    "trim: /LifeEvents/Medicare/* (same per-group pages exist under /Plans/Eligibility/MedicareEligible/*) and step-by-step benefit-review pages"],
  [/^\/LifeEvents\/Moving\/Prime\/|Moving-to-Japan|\/College\/(ServiceAcademy|TravelingSchoolBreaks)/i, "trim: narrow moving/college sub-cases"],
  [/^\/LifeEvents\/InjuredonAD\/TransitionVA\//i, "trim: VA transition detail pages"],
  [/Surv_NANGR\/|\/LODCare\/|\/DEERS\/(BWE|milConnect)|CoverageScenarios/i, "trim: narrow eligibility sub-cases"],
  [/DrugSafety|MHSGENESISRxRefills|\/EyeExams\/EE_|NGRDental\/|FindDentist|Types-of-Providers/i, "trim: narrow covered-service sub-pages"],
  [/\/(Disenrolling|EndingCoverage|DetEligRequest|PayingFees|AnnualIncreases|SplitEnrollment|AccessStandards)$/i, "trim: narrow enrollment sub-pages"],
  [/\/TPRO\/(LAC|EA|PAC)$|\/TAMP\/TCSRC$|\/CHCBP\/(CHCBPClaims|GettingCare)$|\/ECHO\/EHHC$/i, "trim: narrow program sub-pages"],
];

interface Rule { name: string; reason: string; test: (p: string) => boolean }

// Hand-picked "Is It Covered?" pages (174 exist; most are one-paragraph exclusions).
const IS_IT_COVERED = new Set([
  "AppliedBehaviorAnalysis", "MentalHealthTherapeuticServices", "TelementalHealth", "SubstanceUseDisorderTreatment",
  "Residential-Substance-Use-Disorder-Treatment", "PartialHospitalization", "EatingDisorderTreatment",
  "MaternityCare", "PrenatalCare", "BreastPumpsSupplies",
  "InfertilityTreatment", "AssistedReproductiveServices", "BirthControl",
  "EyeExams", "LASIKSurgery",
  "EmergencyCare", "UrgentCare", "AmbulanceServices", "SpecialtyDrugs",
  "Exclusions", "WellChildCare", "CancerScreenings",
  "PhysicalTherapy", "ChiropracticCare", "DurableMedicalEquipment",
  "HospiceCare", "WellWomanExam",
]);

const RULES: Rule[] = [
  { name: "plans-overview", reason: "Plan hub pages: what plans exist, dental plans, special programs overview",
    test: (p) => /^\/Plans(\/(HealthPlans|DentalPlans|SpecialPrograms|New))?$/i.test(p) },
  { name: "plans-health", reason: "Each health plan (Prime, Prime Remote/Overseas, Select, Select Overseas, TFL, TRS, TRR, TYA, USFHP) and its sub-pages",
    test: (p) => /^\/Plans\/HealthPlans\//i.test(p) },
  { name: "plans-enroll", reason: "Enrollment rules, open season, when coverage begins, disenrolling, premiums per plan",
    test: (p) => /^\/Plans\/Enroll(\/|$)/i.test(p) },
  { name: "plans-eligibility", reason: "Who is eligible (ADSM, Guard/Reserve, retirees, survivors, former spouses, children), DEERS, ID cards",
    test: (p) => /^\/Plans\/Eligibility(\/|$)/i.test(p) && !/milConnect\/(eCorrespondence|Proof)$/i.test(p) },
  { name: "plans-new", reason: "TRICARE 101 pages for new service members, spouses and Guard/Reserve",
    test: (p) => /^\/Plans\/New\//i.test(p) },
  { name: "plans-ohi", reason: "Using other health insurance with TRICARE",
    test: (p) => /^\/Plans\/OHI(\/|$)/i.test(p) },
  { name: "plans-special", reason: "Key special programs beneficiaries ask about: TAMP, CHCBP, ECHO (autism/special needs), TRICARE Plus, ACD (autism care demo)",
    test: (p) => /^\/Plans\/SpecialPrograms\/(TAMP|CHCBP|ECHO|Plus|ACD|ProvisionalCoverage)(\/|$)/i.test(p) },
  { name: "costs", reason: "Costs and fees: health plan costs, cost terms, catastrophic cap, dental and prescription costs, paying fees",
    test: (p) => /^\/Costs(\/|$)/i.test(p) },
  { name: "pharmacy", reason: "Pharmacy benefit: eligibility, filling prescriptions, home delivery, formulary, appeals",
    test: (p) => /^\/CoveredServices\/Pharmacy(\/|$)/i.test(p) },
  { name: "lifeevents", reason: "Qualifying life events (baby, marriage, divorce, moving, retiring, separating, Medicare, college, activation)",
    test: (p) => /^\/LifeEvents(\/|$)/i.test(p) && !/\/Resources\//i.test(p) },
  { name: "covered-hubs", reason: "Covered services hubs: dental, vision, mental health, special needs, reproductive health, how benefits become covered",
    test: (p) => /^\/CoveredServices(\/(Dental|Vision|Mental|SpecialNeeds|Reproductive-Health|HowBenefitBecomesCovered)(\/.*)?)?$/i.test(p)
      && !/Video-Series/i.test(p) },
  { name: "covered-isitcovered", reason: "Selected 'Is It Covered?' pages: ABA/autism, mental health, maternity, dental, vision, emergency/urgent care, drugs, therapies, exclusions",
    test: (p) => { const m = p.match(/^\/CoveredServices\/IsItCovered\/([^/]+)$/i); return !!m && IS_IT_COVERED.has(m[1]); } },
  { name: "claims", reason: "Claims basics: filing medical/pharmacy/dental claims, EOBs, denied claims, overseas claims, claim forms",
    test: (p) => /^\/PatientResources\/(Claims(\/|$)|Forms\/ClaimForms$)/i.test(p) },
  { name: "getting-care-basics", reason: "Referrals/pre-authorization and emergency care rules (frequent cost-related questions)",
    test: (p) => /^\/GettingCare\/(ReferralsPreAuth|Appointments\/Emergency|Types-of-Care)$/i.test(p) },
];

function normalize(loc: string): string | null {
  try {
    const u = new URL(loc.replace(/&amp;/g, "&").trim());
    if (!/^(www\.)?tricare\.mil$/i.test(u.hostname)) return null;
    const path = u.pathname.replace(/\/+$/, "") || "/";
    return ORIGIN + path;
  } catch { return null; }
}

const xml = await fetchCachedText(`${ORIGIN}/sitemap.xml`, "_sitemap.xml");
const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
console.log(`sitemap: ${locs.length} URLs`);

const seen = new Set<string>();
const chosen: { url: string; rule: string }[] = [];
const excludedCounts: Record<string, number> = {};
for (const loc of locs) {
  const url = normalize(loc);
  if (!url || seen.has(url.toLowerCase())) continue;
  seen.add(url.toLowerCase());
  const path = new URL(url).pathname;
  const ex = EXCLUDE.find(([re]) => re.test(path));
  if (ex) { excludedCounts[ex[1]] = (excludedCounts[ex[1]] ?? 0) + 1; continue; }
  const rule = RULES.find((r) => r.test(path));
  if (!rule) continue;
  if (!(await isAllowed(url))) { excludedCounts["robots.txt"] = (excludedCounts["robots.txt"] ?? 0) + 1; continue; }
  chosen.push({ url, rule: rule.name });
}

// The sitemap is stale: some listed pages now 404 and their content moved to new URLs (e.g. pharmacy
// sub-pages were merged into tabbed pages, prescription costs moved to /Costs/PharmacyCosts).
// 1) Drop URLs we already know are dead (cached 404 from a previous run).
// 2) Discover replacements: follow in-content links (one level) from the selected hub pages, keeping
//    only links that match the same rules. Hub pages are fetched politely/cached via getPage().
const dead: string[] = [];
const metaFile = (url: string) => join(CACHE_DIR, `${pathSlug(new URL(url).pathname)}.meta.json`);
for (let i = chosen.length - 1; i >= 0; i--) {
  const f = metaFile(chosen[i].url);
  if (existsSync(f) && JSON.parse(readFileSync(f, "utf8")).status === 404) { dead.unshift(chosen[i].url); chosen.splice(i, 1); }
}
const HUB_RE = /^\/(Plans|Plans\/HealthPlans|Plans\/Enroll|Plans\/Eligibility|Costs|Costs\/[^/]+|CoveredServices|CoveredServices\/(Pharmacy|Dental|Vision|Mental|SpecialNeeds)(\/[^/]+)?|LifeEvents|PatientResources\/Claims(\/[^/]+)?)$/i;
let discovered = 0;
for (const c of [...chosen]) {
  const path = new URL(c.url).pathname;
  if (!HUB_RE.test(path)) continue;
  let html: string;
  try { html = (await getPage(c.url)).html; } catch { continue; }
  const $ = cheerio.load(html);
  const root = $("div#content").first().length ? $("div#content").first() : $("[role=main]").first();
  for (const a of root.find("a[href]").toArray()) {
    const href = $(a).attr("href")!;
    if (!/^(\/[A-Za-z]|https?:\/\/(www\.)?tricare\.mil\/)/i.test(href)) continue;
    const url = normalize(new URL(href, ORIGIN).href.replace(/[?#].*$/, ""));
    if (!url || seen.has(url.toLowerCase())) continue;
    seen.add(url.toLowerCase());
    const p = new URL(url).pathname;
    if (EXCLUDE.some(([re]) => re.test(p))) continue;
    const rule = RULES.find((r) => r.test(p));
    if (!rule || !(await isAllowed(url))) continue;
    if (existsSync(metaFile(url)) && JSON.parse(readFileSync(metaFile(url), "utf8")).status === 404) continue;
    chosen.push({ url, rule: rule.name });
    discovered++;
  }
}
console.log(`dropped ${dead.length} dead sitemap URLs, discovered ${discovered} live URLs from hub pages`);

const byRule = new Map<string, string[]>();
for (const c of chosen) byRule.set(c.rule, [...(byRule.get(c.rule) ?? []), c.url]);

const out: string[] = [
  `# tricare.mil URLs selected for the RAG prototype (generated by select-urls.ts from ${ORIGIN}/sitemap.xml)`,
  `# ${chosen.length} URLs. Lines starting with # are comments; scrape.ts reads the other lines.`,
  `# Excluded from the sitemap: ${Object.entries(excludedCounts).map(([k, v]) => `${k} (${v})`).join("; ")}`,
  `# Everything else not matching a rule below (About, HealthWellness, Publications, MediaCenter, most FAQs and`,
  `# 'Is It Covered?' exclusion stubs, contact pages, regional landing redirects) was left out to keep the set focused.`,
  `# Dropped ${dead.length} sitemap URLs that return 404 (sitemap is stale); ${discovered} live URLs were discovered by following links on hub pages.`,
  "",
];
for (const r of RULES) {
  const urls = byRule.get(r.name) ?? [];
  out.push(`## ${r.name} (${urls.length}): ${r.reason}`, ...urls, "");
  console.log(`${r.name.padEnd(22)} ${urls.length}`);
}
writeFileSync(join(HERE, "urls.txt"), out.join("\n"));
console.log(`selected ${chosen.length} URLs -> tools/scrape-web/urls.txt`);
