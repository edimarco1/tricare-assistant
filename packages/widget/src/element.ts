import { AssistantController, type AssistantOptions } from "./assistant.js";
import type { Transport } from "./transport.js";

export const TAG = "tricare-assistant";

/**
 * <tricare-assistant> Web Component. Set `.transport` before (or right after)
 * inserting it; the UI mounts on connect.
 *
 *   import { defineTricareAssistant, HttpTransport } from "@tricare/assistant-widget";
 *   defineTricareAssistant();
 *   const el = document.createElement("tricare-assistant");
 *   el.transport = new HttpTransport("/api/assistant");
 *   document.body.append(el);
 *
 * Attributes: `open` (start open), `page-path` (override location.pathname).
 */
export class TricareAssistantElement extends HTMLElement {
  transport: Transport | null = null;
  controller: AssistantController | null = null;

  connectedCallback() {
    if (this.controller) return;
    if (!this.transport) throw new Error("<tricare-assistant>: set .transport before inserting the element");
    const root = this.shadowRoot ?? this.attachShadow({ mode: "open" });
    const opts: AssistantOptions = { open: this.hasAttribute("open"), pagePath: this.getAttribute("page-path") ?? undefined };
    this.controller = new AssistantController(root, this.transport, opts);
  }
}

/** Registers the element (idempotent). Returns false where custom elements are unavailable (e.g. Firefox content scripts). */
export function defineTricareAssistant(): boolean {
  const reg = globalThis.customElements;
  if (!reg) return false;
  if (!reg.get(TAG)) reg.define(TAG, TricareAssistantElement);
  return true;
}

/**
 * Mount the assistant with a transport. Uses <tricare-assistant> when custom
 * elements work; otherwise a plain host element with the same Shadow DOM UI.
 */
export function mountTricareAssistant(transport: Transport, opts: AssistantOptions & { parent?: HTMLElement } = {}) {
  const parent = opts.parent ?? document.body;
  let host: HTMLElement;
  let controller: AssistantController;
  if (defineTricareAssistant()) {
    const el = document.createElement(TAG) as TricareAssistantElement;
    el.transport = transport;
    if (opts.open) el.setAttribute("open", "");
    if (opts.pagePath) el.setAttribute("page-path", opts.pagePath);
    parent.append(el);
    host = el; controller = el.controller!;
  } else {
    host = document.createElement("div");
    host.id = TAG;
    parent.append(host);
    controller = new AssistantController(host.attachShadow({ mode: "open" }), transport, opts);
  }
  return { host, controller };
}
