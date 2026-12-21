import type { Answer, PipelineEvent } from "../../core/src/types.js";

export type { Answer, PipelineEvent };

/** Options the widget passes with every question. */
export interface AskOptions {
  /** Current page path (location.pathname). Backends may use it as a retrieval hint. */
  pagePath?: string;
}

/**
 * The ONLY seam between the widget UI and whatever answers questions.
 *
 * - RuntimePortTransport: Firefox extension (content script -> background event page)
 * - InPageTransport:      runs the core pipeline in the page (dev harness, Playwright)
 * - HttpTransport:        production shape (POST /api/assistant/ask, SSE events)
 *
 * Implementations stream PipelineEvents through `onEvent` while working and
 * resolve with the final Answer. Conversation state lives behind the transport
 * (server session / background port), so `reset()` starts a new conversation.
 */
export interface Transport {
  ask(question: string, opts: AskOptions, onEvent: (e: PipelineEvent) => void): Promise<Answer>;
  /** Forget the conversation (New chat). */
  reset(): void;
  /** Cancel the in-flight ask. The pending promise rejects with a TransportError code "aborted". */
  abort(): void;
  /** Optional: open settings (the extension's options page). */
  openSettings?(): void;
}

export type TransportErrorCode = "no_key" | "aborted" | "network" | "disconnected" | "server";

export class TransportError extends Error {
  constructor(public code: TransportErrorCode, message: string) {
    super(message);
    this.name = "TransportError";
  }
}

export function isTransportError(e: unknown): e is TransportError {
  return !!e && typeof e === "object" && (e as { name?: string }).name === "TransportError" && "code" in (e as object);
}
