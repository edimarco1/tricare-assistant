/** Starter questions chosen by the page the visitor is on. */
const SETS: { match: RegExp; label: string; questions: string[] }[] = [
  { match: /^\/costs(\/|$)/i, label: "Costs", questions: [
    "How much is the TRICARE Prime enrollment fee for retirees?",
    "What is the catastrophic cap for a retired family?",
    "What are the TRICARE Select deductibles?",
  ] },
  { match: /^\/coveredservices\/pharmacy(\/|$)/i, label: "Pharmacy", questions: [
    "How much do generic drugs cost at a retail network pharmacy?",
    "How do I switch my prescriptions to home delivery?",
    "Do some drugs need prior authorization?",
  ] },
  { match: /^\/plans(\/|$)/i, label: "Plans", questions: [
    "What's the difference between TRICARE Prime and TRICARE Select?",
    "Which plans can retirees and their families use?",
    "Can I change plans outside of open season?",
  ] },
];
const GENERAL = [
  "Which TRICARE plans am I eligible for?",
  "Do I need a referral to see a specialist?",
  "What's covered when I travel overseas?",
];

export function startersFor(path: string): string[] {
  return SETS.find((s) => s.match.test(path))?.questions ?? GENERAL;
}
