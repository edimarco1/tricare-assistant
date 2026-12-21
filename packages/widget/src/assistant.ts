import type { Answer, Citation, PipelineEvent } from "../../core/src/types.js";
import { isTransportError, type Transport } from "./transport.js";
import { startersFor } from "./starters.js";
import { icon } from "./icons.js";
import tokensCss from "./tokens.css";
import widgetCss from "./widget.css";

export interface AssistantOptions {
  /** Page path used to pick starter questions and sent to the backend as a hint. */
  pagePath?: string;
  /** Start with the panel open. */
  open?: boolean;
}

/** Tiny DOM builder. Text is always set via textContent, never parsed as HTML. */
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K, attrs: Record<string, string | boolean | undefined> = {}, ...kids: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k === "class") el.className = String(v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids) if (k !== null && k !== undefined && k !== false) el.append(k);
  return el;
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const isHttp = (u: string) => /^https?:\/\//i.test(u);
let instanceSeq = 0;

/**
 * The assistant UI, mountable into any ShadowRoot. `<tricare-assistant>` is a
 * thin custom-element wrapper around this; the Firefox content script mounts it
 * into a plain host element because content scripts can't define custom elements.
 */
export class AssistantController {
  private uid = `ta${++instanceSeq}`;
  private launcher!: HTMLButtonElement;
  private panel!: HTMLElement;
  private log!: HTMLElement;
  private input!: HTMLTextAreaElement;
  private sendBtn!: HTMLButtonElement;
  private live!: HTMLElement;
  private running = false;
  /** Debug mode shows the "How I found this" trace, cost/latency stats and pipeline badges. Off by default. */
  private debug = readDebugPref();
  private debugBtn!: HTMLButtonElement;
  private turn = 0;
  private pagePath: string;

  constructor(private root: ShadowRoot, private transport: Transport, opts: AssistantOptions = {}) {
    this.pagePath = opts.pagePath ?? location.pathname;
    this.render();
    if (opts.open) this.open();
  }

  // ------------------------------------------------------------ skeleton
  private render() {
    const style = h("style");
    style.textContent = `${tokensCss}\n${widgetCss}`;

    this.launcher = h("button", { class: "launcher", type: "button", "aria-label": "Ask TRICARE", "aria-haspopup": "dialog", "aria-expanded": "false" },
      icon("chat", 28), h("span", { class: "tip", "aria-hidden": "true" }, "Ask TRICARE"));
    this.launcher.addEventListener("click", () => this.open());

    const titleId = `${this.uid}-title`;
    const newBtn = h("button", { class: "hbtn", type: "button", title: "New chat", "aria-label": "New chat" }, icon("plus", 18), h("span", { class: "txt" }, "New chat"));
    newBtn.addEventListener("click", () => this.newChat());
    this.debugBtn = h("button", { class: "hbtn icon-only debug-toggle", type: "button", title: "Show how answers are found (debug)", "aria-label": "Debug details", "aria-pressed": String(this.debug) }, icon("debug", 20));
    this.debugBtn.addEventListener("click", () => this.setDebug(!this.debug));
    const closeBtn = h("button", { class: "hbtn icon-only", type: "button", title: "Close", "aria-label": "Close assistant" }, icon("close", 20));
    closeBtn.addEventListener("click", () => this.close());

    this.log = h("div", { class: "log", tabindex: "-1" });
    this.live = h("div", { class: "sr-only", "aria-live": "polite", "aria-atomic": "true" });

    this.input = h("textarea", { rows: "1", placeholder: "Ask a question about TRICARE", "aria-label": "Your question", maxlength: "1000" });
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.submit(); }
    });
    this.input.addEventListener("input", () => this.autosize());
    this.sendBtn = h("button", { class: "send", type: "button", "aria-label": "Send" }, icon("send", 20));
    this.sendBtn.addEventListener("click", () => (this.running ? this.stop() : this.submit()));

    this.panel = h("section", { class: "panel", role: "dialog", "aria-modal": "false", "aria-labelledby": titleId, hidden: true },
      h("div", { class: "header" },
        h("h2", { id: titleId }, "TRICARE Assistant"),
        h("span", { class: "spacer" }),
        this.debugBtn, newBtn, closeBtn),
      h("p", { class: "disclaimer" }, icon("info", 15),
        h("span", {}, "Answers come from tricare.mil and TRICARE publications. Don't enter personal info.")),
      this.log,
      h("div", { class: "composer" },
        h("div", { class: "inputrow" }, this.input, this.sendBtn),
        h("p", { class: "hint" }, "Enter to send · Shift+Enter for a new line")),
      this.live);
    this.panel.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.stopPropagation(); this.close(); }
    });

    this.panel.classList.toggle("debug", this.debug);
    this.root.append(style, this.launcher, this.panel);
    this.renderWelcome();
  }

  private renderWelcome() {
    const list = h("div", { class: "chips" });
    for (const q of startersFor(this.pagePath)) list.append(this.suggestButton(q, "help"));
    this.log.replaceChildren(h("div", { class: "welcome" },
      h("h3", {}, "How can I help?"),
      h("p", {}, "Ask about TRICARE plans, costs, pharmacy and coverage. I'll answer with quotes and links to the source."),
      h("p", { class: "label" }, "Try asking"),
      list));
  }

  private suggestButton(q: string, ic: string) {
    const b = h("button", { class: "suggest", type: "button" }, icon(ic, 16), h("span", {}, q));
    b.addEventListener("click", () => this.ask(q));
    return b;
  }

  setDebug(on: boolean) {
    this.debug = on;
    this.panel.classList.toggle("debug", on);
    this.debugBtn.setAttribute("aria-pressed", String(on));
    try { localStorage.setItem(DEBUG_KEY, on ? "1" : "0"); } catch { /* storage blocked */ }
    this.announce(on ? "Debug details shown" : "Debug details hidden");
  }

  // ------------------------------------------------------- open / close
  open() {
    this.panel.hidden = false;
    this.launcher.hidden = true;
    this.launcher.setAttribute("aria-expanded", "true");
    requestAnimationFrame(() => this.input.focus());
  }

  close() {
    this.panel.hidden = true;
    this.launcher.hidden = false;
    this.launcher.setAttribute("aria-expanded", "false");
    this.launcher.focus();
  }

  get isOpen() { return !this.panel.hidden; }

  newChat() {
    if (this.running) this.transport.abort();
    this.transport.reset();
    this.setRunning(false);
    this.renderWelcome();
    this.announce("Started a new chat.");
    this.input.value = ""; this.autosize();
    this.input.focus();
  }

  stop() { if (this.running) this.transport.abort(); }

  private autosize() {
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(this.input.scrollHeight + 2, 120)}px`;
  }

  private setRunning(on: boolean) {
    this.running = on;
    this.sendBtn.classList.toggle("stop", on);
    this.sendBtn.replaceChildren(icon(on ? "stop" : "send", 20));
    this.sendBtn.setAttribute("aria-label", on ? "Stop" : "Send");
  }

  private announce(text: string) {
    this.live.textContent = "";
    setTimeout(() => { this.live.textContent = text; }, 30);
  }

  private scrollToEnd() { this.log.scrollTop = this.log.scrollHeight; }

  private submit() {
    const q = this.input.value.trim();
    if (!q || this.running) return;
    this.input.value = ""; this.autosize();
    void this.ask(q);
  }

  // ---------------------------------------------------------------- ask
  async ask(question: string) {
    if (this.running) return;
    if (!this.isOpen) this.open();
    this.log.querySelector(".welcome")?.remove();
    this.log.append(h("div", { class: "msg-user" }, question));

    const turn = ++this.turn;
    const card = h("article", { class: "card", "aria-busy": "true", "aria-label": "Assistant answer" });
    // clean mode shows only a one-line status; debug mode shows the live trace
    const workingText = h("span", {}, "Searching tricare.mil…");
    const working = h("p", { class: "working" }, h("span", { class: "spinner", "aria-hidden": "true" }), workingText);
    const trace = new TraceView((t) => { workingText.textContent = t; });
    card.append(working, trace.el);
    this.log.append(card);
    this.scrollToEnd();
    this.setRunning(true);
    this.announce("Searching tricare.mil…");

    const warnings: string[] = [];
    let cacheHit = false;
    try {
      const answer = await this.transport.ask(question, { pagePath: this.pagePath }, (e) => {
        if (turn !== this.turn) return;
        trace.add(e);
        if (e.type === "warning") warnings.push(e.message);
        if (e.type === "cache_hit") cacheHit = true;
        if (e.type === "step" && e.step === "judge") this.announce("Checking results…");
        if (e.type === "step" && e.step === "answer") this.announce("Writing the answer…");
        this.scrollToEnd();
      });
      if (turn !== this.turn) return;
      trace.finish(answer, cacheHit || !!answer.fromCache);
      this.renderAnswer(card, answer, warnings, trace);
      this.announce(`Answer: ${answer.summary.replace(/\[\d+\]/g, "")}`);
      // keep the question in view, not the bottom of a long card
      card.previousElementSibling?.scrollIntoView({ block: "start" });
    } catch (err) {
      if (turn !== this.turn) return;
      trace.finish(null, false);
      this.renderError(card, err, question, trace);
    } finally {
      if (turn === this.turn) { card.removeAttribute("aria-busy"); this.setRunning(false); }
    }
  }

  // ------------------------------------------------------------- answer
  private renderAnswer(card: HTMLElement, a: Answer, warnings: string[], trace: TraceView) {
    const kids: Node[] = [];
    const cites = new Map(a.citations.map((c) => [c.n, c]));
    const turn = this.turn; // captured: links in older answers must keep pointing at their own chips
    const srcId = (n: number) => `${this.uid}-t${turn}-src${n}`;

    const badges = h("div", { class: "badges" });
    if (a.fromCache) badges.append(h("span", { class: "badge cache" }, icon("bolt", 14), "From cache — no model call"));
    if (trace.escalations.length) {
      badges.append(h("span", { class: "badge escalated", title: trace.escalations.filter(Boolean).join("\n") || "A step was retried on a stronger model" },
        icon("up", 14), `Escalated to ${escalationName(trace.escalations)}`));
    }
    if (a.status === "not_found") badges.append(h("span", { class: "badge status" }, "Not found in sources"));
    if (a.status === "out_of_scope") badges.append(h("span", { class: "badge status" }, "Outside what I can answer"));
    if (badges.childElementCount) kids.push(badges);

    // user-relevant warnings (e.g. personal info removed) go first; pipeline/dev warnings go above the trace
    const warnLine = (w: string) => h("p", { class: "warning", role: "note" }, icon("warn", 15), h("span", {}, w));
    const userWarn = (w: string) => /personal|identifier/i.test(w);
    for (const w of warnings.filter(userWarn)) kids.push(warnLine(w));

    const summary = h("div", { class: "summary" });
    for (const para of a.summary.split(/\n{2,}/)) {
      if (!para.trim()) continue;
      summary.append(this.linkify(para.trim(), cites, srcId));
    }
    kids.push(summary);

    if (a.clarifyingQuestion) {
      kids.push(h("p", { class: "clarify" }, icon("help", 18), h("span", {}, a.clarifyingQuestion)));
    }

    if (a.quotes.length) {
      const qs = h("div", { class: "quotes" });
      for (const q of a.quotes) {
        const c = cites.get(q.citation);
        const foot = h("footer", {});
        if (q.verified) foot.append(h("span", { class: "verified", title: "This text was found word-for-word in the source" }, icon("check", 14), "Verified quote"));
        if (c) foot.append(this.refLink(c, srcId, `[${c.n}] ${c.title}${c.kind === "pdf" && c.page ? `, p.${c.page}` : ""}`, `Source ${c.n}: ${shortTitle(c)}`));
        qs.append(h("blockquote", {}, h("p", {}, `“${q.text}”`), foot));
      }
      kids.push(h("section", {}, h("h4", { class: "section-h" }, icon("quote", 16), "What the source says"), qs));
    }

    if (a.citations.length) {
      const row = h("div", { class: "sources" });
      for (const c of a.citations) row.append(this.sourceChip(c, srcId(c.n)));
      kids.push(h("section", {}, h("h4", { class: "section-h" }, icon("doc", 16), "Sources"), row));
    }

    if (a.followUps.length) {
      const fu = h("div", { class: "followups" });
      for (const q of a.followUps) fu.append(this.suggestButton(q, "chevron"));
      kids.push(h("section", {}, h("h4", { class: "section-h" }, "Related questions"), fu));
    }

    for (const w of warnings.filter((w) => !userWarn(w))) { const el = warnLine(w); el.classList.add("dev"); kids.push(el); }
    kids.push(trace.el);
    const s = a.stats;
    const stats = a.fromCache
      ? `From cache · 0 model calls · $0.0000 · ${(s.ms / 1000).toFixed(1)}s`
      : `${plural(s.searches, "search", "searches")} · ${plural(s.llmCalls, "model call")} · $${s.costUsd.toFixed(4)} · ${(s.ms / 1000).toFixed(1)}s`;
    kids.push(h("p", { class: "stats" }, stats));
    card.replaceChildren(...kids);
  }

  /** Build a paragraph from model text. Only [n] markers for known citations become links. */
  private linkify(text: string, cites: Map<number, Citation>, srcId: (n: number) => string) {
    const p = h("p");
    let last = 0;
    for (const m of text.matchAll(/\[(\d+)\]/g)) {
      const c = cites.get(Number(m[1]));
      if (!c) continue;
      if (m.index! > last) p.append(text.slice(last, m.index).replace(/\s+$/, ""));
      p.append(h("sup", { class: "ref" }, this.refLink(c, srcId, String(c.n), `Source ${c.n}: ${c.title}`)));
      last = m.index! + m[0].length;
    }
    if (last < text.length) p.append(text.slice(last));
    return p;
  }

  private refLink(c: Citation, srcId: (n: number) => string, label: string, aria?: string) {
    const a = h("a", { href: isHttp(c.url) ? c.url : "#", target: isHttp(c.url) ? "_blank" : undefined, rel: "noopener noreferrer", "aria-label": aria, title: c.title }, label);
    a.addEventListener("click", (e) => {
      const chip = this.root.getElementById(srcId(c.n));
      if (!chip) return;
      e.preventDefault();
      chip.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      chip.classList.remove("flash"); void (chip as HTMLElement).offsetWidth; chip.classList.add("flash");
      (chip as HTMLElement).focus({ preventScroll: true });
    });
    return a;
  }

  private sourceChip(c: Citation, id: string) {
    const head = c.headingPath.filter((x) => x && x !== c.title).at(-1);
    const where = [c.title, ...c.headingPath].join(" › ") + (c.pubDate ? ` (${c.pubDate})` : "");
    const body = h("span", { class: "body" },
      h("span", { class: "t" }, c.title, c.kind === "pdf" ? h("span", { class: "pg" }, c.page ? ` · PDF p.${c.page}` : " · PDF") : null),
      head ? h("span", { class: "hd" }, head) : null);
    const inner: Node[] = [h("span", { class: "n" }, String(c.n)), icon(c.kind === "pdf" ? "pdf" : "doc", 15), body];
    if (isHttp(c.url)) {
      inner.push(icon("ext", 13));
      return h("a", { class: "src", id, href: c.url, target: "_blank", rel: "noopener noreferrer", title: where, "aria-label": `Source ${c.n}: ${where} (opens in a new tab)` }, ...inner);
    }
    return h("span", { class: "src", id, tabindex: "-1", title: where }, ...inner);
  }

  private renderError(card: HTMLElement, err: unknown, question: string, trace: TraceView) {
    const code = isTransportError(err) ? err.code : "server";
    if (code === "aborted") {
      card.replaceWith(h("p", { class: "note" }, "Stopped."));
      this.announce("Stopped.");
      return;
    }
    card.classList.add("error-card");
    const kids: Node[] = [];
    if (code === "no_key") {
      kids.push(h("div", { class: "summary" }, h("p", {}, "Almost ready! Set your OpenRouter key in the extension options, then ask again.")));
      if (this.transport.openSettings) {
        const b = h("button", { class: "btn", type: "button" }, icon("gear", 16), "Open extension options");
        b.addEventListener("click", () => this.transport.openSettings!());
        kids.push(h("div", { class: "btnrow" }, b));
      }
      this.announce("Set your OpenRouter key in the extension options.");
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      kids.push(h("div", { class: "summary" }, h("p", {}, "Sorry, something went wrong while answering."), h("p", { class: "stats" }, msg)));
      const retry = h("button", { class: "btn", type: "button" }, icon("loop", 16), "Try again");
      retry.addEventListener("click", () => { card.previousElementSibling?.remove(); card.remove(); void this.ask(question); });
      kids.push(h("div", { class: "btnrow" }, retry));
      this.announce("Sorry, something went wrong.");
    }
    if (trace.count) kids.push(trace.el);
    card.replaceChildren(...kids);
  }
}

/** "anthropic/claude-haiku-5.5" (or a detail mentioning it) -> "Claude Haiku 5.5". */
function escalationName(details: string[]) {
  const id = details.join(" ").match(/[\w.-]+\/([\w.-]+)/)?.[1];
  if (!id) return "a stronger model";
  return id.split("-").map((w) => (/^\d/.test(w) ? w : w[0].toUpperCase() + w.slice(1))).join(" ");
}

function shortTitle(c: Citation) {
  const head = c.headingPath.at(-1);
  return head && head !== c.title ? `${c.title} — ${head}` : c.title;
}

// ------------------------------------------------------------------ trace
/** "How I found this": live while running (expanded), collapsed afterwards. */
class TraceView {
  el: HTMLDetailsElement;
  private list = h("ol");
  private status = h("span", {}, "Searching tricare.mil…");
  private label = h("span", { class: "thinking" }, h("span", { class: "spinner", "aria-hidden": "true" }), this.status);
  private meta = h("span", { class: "meta" }, "0s");
  private t0 = Date.now();
  private timer: ReturnType<typeof setInterval>;
  private calls = new Map<string, HTMLElement>();   // search query -> its row (results attach to it)
  private pending: { li: HTMLElement; t0: number; text: HTMLElement } | null = null;
  count = 0;
  /** details of "escalate" steps (shown as a badge on the answer) */
  escalations: string[] = [];

  constructor(private onStatus?: (text: string) => void) {
    this.el = h("details", { class: "trace live", open: true },
      h("summary", {}, icon("chevron", 14, "ic chev"), this.label, this.meta),
      this.list);
    this.timer = setInterval(() => this.tick(), 250);
  }

  private setStatus(t: string) { this.status.textContent = t; this.onStatus?.(t); }

  private tick() {
    const s = Math.floor((Date.now() - this.t0) / 1000);
    this.meta.textContent = `${s}s`;
    if (this.pending) {
      const w = Math.floor((Date.now() - this.pending.t0) / 1000);
      this.pending.text.textContent = w >= 3 ? `Waiting for the model… ${w}s` : "Waiting for the model…";
    }
  }

  private row(ic: string, content: (Node | string)[], cls = "", ms?: number) {
    this.count++;
    const li = h("li", { class: cls }, icon(ic, 14), h("span", {}, ...content));
    if (ms !== undefined && ms > 0) li.append(fmtMs(ms));
    this.list.append(li);
    return li;
  }

  /** A row with a spinner while a model call is in flight (replaced by the llm event). */
  private startPending() {
    this.clearPending();
    const text = h("span", {}, "Waiting for the model…");
    const li = h("li", { class: "pending" }, h("span", { class: "spinner sm", "aria-hidden": "true" }), text);
    this.list.append(li);
    this.pending = { li, t0: Date.now(), text };
  }
  private clearPending() { this.pending?.li.remove(); this.pending = null; }

  add(e: PipelineEvent) {
    switch (e.type) {
      case "step": {
        const map: Record<string, [string, string, string?]> = {
          plan: ["plan", "Planning searches", "Planning searches…"],
          search: ["search", "Searching", "Searching tricare.mil…"],
          judge: ["judge", "Checking relevance", "Checking which results are relevant…"],
          followup: ["loop", "Follow-up round", "Searching again for missing details…"],
          filter: ["judge", "Filtering"],
          answer: ["pen", "Writing answer", "Writing the answer…"],
          context: ["layers", "Packing context"],
          escalate: ["up", "Escalated", "Retrying with a stronger model…"],
        };
        const [ic, label, live] = map[e.step] ?? ["info", e.step];
        this.clearPending();
        this.row(ic, [h("b", {}, label), ...(e.detail ? [` · ${e.detail}`] : [])], `step step-${e.step}`);
        if (e.step === "escalate") this.escalations.push(e.detail ?? "");
        if (live) this.setStatus(live);
        if (e.step === "plan" || e.step === "judge" || e.step === "context" || e.step === "escalate") this.startPending();
        break;
      }
      case "tool_call": {
        const li = this.row(e.name === "search_site" ? "search" : "layers", [h("code", {}, prettyEndpoint(e.endpoint))], "call");
        if (e.name === "search_site" && typeof e.args.query === "string") this.calls.set(e.args.query, li);
        break;
      }
      case "tool_result": {
        // search results attach to their own GET row: "8 results for "q" - top: Title"
        const m = e.name === "search_site" ? /^(\d+) results? for "(.*)"(?: - top: (.*))?$/.exec(e.summary) : null;
        const li = m && this.calls.get(m[2]);
        if (li) {
          li.querySelector(":scope > span")!.append(h("span", { class: "res" }, icon("check", 12), `${m![1]} results${m![3] ? ` · top: ${m![3]}` : ""}`));
          li.append(fmtMs(e.ms));
        } else {
          this.clearPending();
          this.row("check", [e.summary], "sub", e.ms);
        }
        break;
      }
      case "llm": {
        this.clearPending();
        const tok = e.usage.promptTokens + e.usage.completionTokens;
        this.row("cpu", [`Model call (${e.purpose}) · ${e.model.split("/").pop()} · ${tok.toLocaleString()} tokens`], "llm", e.ms);
        if (e.purpose === "answer") this.setStatus("Checking quotes…");
        break;
      }
      case "cache_hit":
        this.clearPending();
        this.row("bolt", ["Found a matching answer in the cache"], "cache");
        break;
      case "warning":
        this.row("warn", [e.message], "warn");
        break;
    }
  }

  finish(a: Answer | null, cached: boolean) {
    clearInterval(this.timer);
    this.clearPending();
    this.el.classList.remove("live");
    if (a && cached && !this.count) this.add({ type: "cache_hit", key: "" });
    this.label.replaceChildren("How I found this");
    this.meta.textContent = a ? `${plural(a.stats.searches, "search", "searches")} · ${plural(a.stats.llmCalls, "model call")}` : `${((Date.now() - this.t0) / 1000).toFixed(1)}s`;
    this.el.open = false;
  }
}

function fmtMs(ms: number) {
  return h("span", { class: "ms" }, ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
}

function prettyEndpoint(ep: string) {
  // GET /api/search?q=tricare%20prime -> GET /api/search?q=tricare+prime (readable, still a URL)
  return ep.replace(/q=([^&\s]+)/, (_m, q: string) => {
    try { return "q=" + decodeURIComponent(q).replace(/\s+/g, "+"); } catch { return "q=" + q; }
  });
}

const DEBUG_KEY = "tricare-assistant:debug";
function readDebugPref() {
  try { return localStorage.getItem(DEBUG_KEY) === "1"; } catch { return false; }
}
