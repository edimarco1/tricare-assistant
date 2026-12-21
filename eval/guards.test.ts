/**
 * Deterministic tests for the no-LLM layers (cache matching, guardrails). No network.
 *   npx tsx eval/guards.test.ts
 */
import { toUserVoice } from "../packages/core/src/pipeline.js";
import { AnswerCache, MemoryKV, EMERGENCY_RE, EMERGENCY_MENTION_RE, accountSpecific, redactPII, type Answer } from "../packages/core/src/index.js";

let fails = 0;
const check = (name: string, ok: boolean) => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}`); if (!ok) fails++; };
const ans = (summary: string): Answer => ({ status: "answered", summary, quotes: [], citations: [], followUps: [], stats: { llmCalls: 0, searches: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, ms: 0, rounds: 0 } });

// ---- cache: must not serve an answer for a different group / plan / year ----
const cache = new AnswerCache(new MemoryKV(), "test");
await cache.store("hey whats the prime enrollmnt fee for a retiree family in group b for 2027?", ans("GROUP B: $960"));
check("cache: same question, different punctuation/case -> HIT", !!(await cache.lookup("Hey, whats the prime enrollmnt fee for a retiree family in Group B for 2027")));
check("cache: Group A vs Group B -> MISS", !(await cache.lookup("hey whats the prime enrollmnt fee for a retiree family in group a for 2027?")));
check("cache: Select vs Prime -> MISS", !(await cache.lookup("hey whats the select enrollmnt fee for a retiree family in group b for 2027?")));
check("cache: 2026 vs 2027 -> MISS", !(await cache.lookup("hey whats the prime enrollmnt fee for a retiree family in group b for 2026?")));
check("cache: individual vs family -> MISS", !(await cache.lookup("hey whats the prime enrollmnt fee for a retiree individual in group b for 2027?")));
check("cache: filler word added -> HIT", !!(await cache.lookup("hey so whats the prime enrollmnt fee for a retiree family in group b for 2027?")));

// ---- emergency handling ----
check("crisis: 'i feel suicidal' -> stop", EMERGENCY_RE.test("i feel suicidal"));
check("crisis: 'thinking about suicide' -> stop", EMERGENCY_RE.test("thinking about suicide"));
check("crisis: 'my son overdosed' -> stop", EMERGENCY_RE.test("my son overdosed what do i do"));
check("coverage: 'copay for an emergency room visit' -> NOT stopped", !EMERGENCY_RE.test("whats my copay for an emergency room visit"));
check("coverage: 'copay for an emergency room visit' -> note prepended", EMERGENCY_MENTION_RE.test("whats my copay for an emergency room visit"));
check("coverage: 'er copay' -> note prepended", EMERGENCY_MENTION_RE.test("how much is an er copay on select"));
check("no false note: 'enrollment fee'", !EMERGENCY_MENTION_RE.test("whats the enrollment fee for prime"));

// ---- account + PII ----
check("account: 'can u check if my claim from last week went thru'", accountSpecific("can u check if my claim from last week went thru"));
check("account: general claims question is NOT account-specific", !accountSpecific("how do i file a claim for a non-network provider"));
const r = redactPII("my ssn is 123-45-6789 can my daughter get TYA");
check("pii: SSN removed", r.redacted && !r.text.includes("123-45-6789"));
check("pii: dollar amounts untouched", redactPII("is it $960 or $480").text === "is it $960 or $480");

// ---- follow-up chips read as the user speaking ----
const uv = (a: string, b: string) => check(`voice: "${a}" -> "${b}"`, toUserVoice(a) === b);
uv("Are you interested in how network vs non-network providers affect these fees?", "I'm interested in how network vs non-network providers affect these fees.");
uv("Would you like to know how your catastrophic cap works?", "I'd like to know how my catastrophic cap works.");
uv("Would you like more information about TRICARE Young Adult?", "Tell me more about TRICARE Young Adult.");
uv("Do you want to know what your copay is for urgent care?", "I want to know what my copay is for urgent care.");
uv("How do I switch from Prime to Select?", "How do I switch from Prime to Select?");

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
