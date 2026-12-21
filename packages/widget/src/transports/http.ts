import type { Answer, PipelineEvent } from "../../../core/src/types.js";
import { TransportError, type AskOptions, type Transport } from "../transport.js";

/**
 * PRODUCTION SHAPE (stub, not exercised by the prototype).
 *
 * The site backend would expose:
 *
 *   POST /api/assistant/ask
 *   Content-Type: application/json
 *   Accept: text/event-stream
 *   { "question": string, "sessionId": string, "pagePath"?: string }
 *
 * and respond with Server-Sent Events:
 *
 *   event: pipeline   data: <PipelineEvent JSON>     (0..n, the live trace)
 *   event: answer     data: <Answer JSON>            (exactly 1, then the stream ends)
 *   event: error      data: {"code": TransportErrorCode, "message": string}
 *
 *   POST /api/assistant/reset   { "sessionId": string }   -> 204
 *
 * The server holds the LLM key, the ConversationMemory (keyed by sessionId),
 * the shared AnswerCache, rate limits and spend caps. The browser only ever
 * sees PipelineEvents and the final Answer, the same types the other
 * transports use, so the widget does not change.
 *
 * We use fetch + a ReadableStream parser instead of EventSource, because
 * EventSource cannot POST a body or carry an AbortSignal.
 */
export class HttpTransport implements Transport {
  private ctrl: AbortController | null = null;
  private sessionId = newSessionId();

  constructor(private baseUrl = "/api/assistant") {}

  async ask(question: string, opts: AskOptions, onEvent: (e: PipelineEvent) => void): Promise<Answer> {
    this.ctrl?.abort();
    const ctrl = (this.ctrl = new AbortController());
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/ask`, {
        method: "POST",
        signal: ctrl.signal,
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ question, sessionId: this.sessionId, pagePath: opts.pagePath }),
      });
    } catch (e) {
      throw new TransportError(ctrl.signal.aborted ? "aborted" : "network", (e as Error).message);
    }
    if (!res.ok || !res.body) throw new TransportError("server", `HTTP ${res.status}`);

    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let sep: number;
        while ((sep = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, sep); buf = buf.slice(sep + 2);
          const ev = /^event: ?(.*)$/m.exec(frame)?.[1]?.trim() ?? "message";
          const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
          if (!data) continue;
          const payload = JSON.parse(data);
          if (ev === "pipeline") onEvent(payload as PipelineEvent);
          else if (ev === "answer") return payload as Answer;
          else if (ev === "error") throw new TransportError(payload.code ?? "server", payload.message ?? "Server error");
        }
      }
    } catch (e) {
      if (ctrl.signal.aborted) throw new TransportError("aborted", "Stopped");
      throw e;
    } finally {
      if (this.ctrl === ctrl) this.ctrl = null;
    }
    throw new TransportError("server", "Stream ended without an answer");
  }

  abort() { this.ctrl?.abort(); this.ctrl = null; }

  reset() {
    this.abort();
    const old = this.sessionId;
    this.sessionId = newSessionId();
    void fetch(`${this.baseUrl}/reset`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: old }) }).catch(() => {});
  }
}

function newSessionId() {
  return globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2) + Date.now().toString(36);
}
