import type { Answer, PipelineEvent } from "../../../core/src/types.js";
import type { TransportErrorCode } from "../transport.js";

/** Port name used by content script <-> background. */
export const PORT_NAME = "tricare-assistant";

/** Content script -> background. */
export type ClientMsg =
  | { type: "ask"; id: string; question: string; pagePath?: string }
  | { type: "abort"; id?: string }
  | { type: "reset" }
  | { type: "openOptions" }
  /** Keep-alive while a question is in flight: Firefox suspends an idle event page after 30 s, and an open port alone does not count as activity. */
  | { type: "ping" };

/** Background -> content script. */
export type ServerMsg =
  | { type: "event"; id: string; event: PipelineEvent }
  | { type: "answer"; id: string; answer: Answer }
  | { type: "error"; id: string; code: TransportErrorCode; message: string };
