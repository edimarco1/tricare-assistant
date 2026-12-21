import type { Answer, PipelineEvent } from "../../../core/src/types.js";
import { TransportError, type AskOptions, type Transport } from "../transport.js";
import { PORT_NAME, type ClientMsg, type ServerMsg } from "./port-protocol.js";

/** Minimal shape of browser.runtime.Port (avoids a dependency on webextension types). */
export interface RuntimePortLike {
  postMessage(msg: unknown): void;
  disconnect(): void;
  onMessage: { addListener(cb: (msg: any) => void): void };
  onDisconnect: { addListener(cb: () => void): void };
}
export type ConnectFn = (info: { name: string }) => RuntimePortLike;

interface Pending { resolve: (a: Answer) => void; reject: (e: unknown) => void; onEvent: (e: PipelineEvent) => void }

/**
 * Extension transport: talks to the background event page over a long-lived
 * runtime port. The background keeps one ConversationMemory per port, so
 * reconnecting (e.g. after Firefox suspends the event page) starts fresh.
 */
export class RuntimePortTransport implements Transport {
  private port: RuntimePortLike | null = null;
  private pending = new Map<string, Pending>();
  private seq = 0;
  private current: string | null = null;
  private keepAlive: ReturnType<typeof setInterval> | null = null;

  constructor(private connect: ConnectFn) {}

  private ensurePort(): RuntimePortLike {
    if (this.port) return this.port;
    const port = this.connect({ name: PORT_NAME });
    port.onMessage.addListener((m: ServerMsg) => this.onMessage(m));
    port.onDisconnect.addListener(() => {
      if (this.port === port) this.port = null;
      for (const [id, p] of this.pending) p.reject(new TransportError("disconnected", "Lost connection to the assistant. Please try again."));
      this.pending.clear();
      this.current = null;
    });
    this.port = port;
    return port;
  }

  private send(msg: ClientMsg) { this.ensurePort().postMessage(msg); }

  /**
   * Firefox suspends an event page after ~30 s without incoming events, even
   * with a port open, which killed long Liquid answers mid-pipeline. Each
   * message the background receives resets that timer, so ping every 10 s
   * while anything is pending.
   */
  private startKeepAlive() {
    if (this.keepAlive) return;
    this.keepAlive = setInterval(() => {
      if (this.pending.size === 0 || !this.port) { this.stopKeepAlive(); return; }
      try { this.port.postMessage({ type: "ping" } satisfies ClientMsg); } catch { /* onDisconnect handles it */ }
    }, 10_000);
  }
  private stopKeepAlive() { if (this.keepAlive) { clearInterval(this.keepAlive); this.keepAlive = null; } }

  private onMessage(m: ServerMsg) {
    const p = this.pending.get(m.id);
    if (!p) return;
    if (m.type === "event") { p.onEvent(m.event); return; }
    this.pending.delete(m.id);
    if (this.current === m.id) this.current = null;
    if (m.type === "answer") p.resolve(m.answer);
    else p.reject(new TransportError(m.code, m.message));
  }

  ask(question: string, opts: AskOptions, onEvent: (e: PipelineEvent) => void): Promise<Answer> {
    const id = `q${++this.seq}-${Date.now().toString(36)}`;
    this.current = id;
    return new Promise<Answer>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onEvent });
      this.startKeepAlive();
      try { this.send({ type: "ask", id, question, pagePath: opts.pagePath }); }
      catch (e) { this.pending.delete(id); reject(new TransportError("disconnected", String((e as Error).message ?? e))); }
    });
  }

  abort() {
    const id = this.current;
    if (!id) return;
    try { this.send({ type: "abort", id }); } catch { /* port gone */ }
    const p = this.pending.get(id);
    this.pending.delete(id);
    this.current = null;
    p?.reject(new TransportError("aborted", "Stopped"));
  }

  reset() {
    this.abort();
    try { this.send({ type: "reset" }); } catch { /* port gone: next ask reconnects with fresh memory */ }
  }

  openSettings() { try { this.send({ type: "openOptions" }); } catch { /* ignore */ } }
}
