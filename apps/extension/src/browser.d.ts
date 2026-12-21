// Minimal ambient typing for the WebExtension `browser` global (only what we use),
// to avoid adding a @types dependency to the workspace root.
declare namespace browser {
  namespace runtime {
    interface Port {
      name: string;
      sender?: { tab?: { id?: number }; url?: string };
      postMessage(msg: unknown): void;
      disconnect(): void;
      onMessage: { addListener(cb: (msg: any, port: Port) => void): void };
      onDisconnect: { addListener(cb: (port: Port) => void): void };
    }
    function connect(info?: { name?: string }): Port;
    function getURL(path: string): string;
    function openOptionsPage(): Promise<void>;
    const onConnect: { addListener(cb: (port: Port) => void): void };
  }
  namespace storage {
    const local: {
      get(keys?: string | string[] | null): Promise<Record<string, any>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    };
  }
}
