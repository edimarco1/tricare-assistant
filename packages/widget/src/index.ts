export { AssistantController, type AssistantOptions } from "./assistant.js";
export { TricareAssistantElement, defineTricareAssistant, mountTricareAssistant, TAG } from "./element.js";
export { TransportError, isTransportError, type Transport, type AskOptions, type TransportErrorCode } from "./transport.js";
export { RuntimePortTransport } from "./transports/runtime-port.js";
export { HttpTransport } from "./transports/http.js";
export { startersFor } from "./starters.js";
// InPageTransport is exported from "./transports/in-page.js" on purpose (not here):
// it pulls the whole core pipeline into the bundle and is dev/test only.
