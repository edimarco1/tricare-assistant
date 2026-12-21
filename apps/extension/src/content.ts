/**
 * Content script on *.tricare.mil: mounts the assistant with the extension
 * transport. Firefox content scripts can't register custom elements (their
 * `customElements` is null), so mountTricareAssistant falls back to a plain
 * host element with the same Shadow DOM UI. On a real site deployment the
 * page would just do: defineTricareAssistant(); <tricare-assistant> + HttpTransport.
 */
import { mountTricareAssistant, TAG } from "../../../packages/widget/src/element.js";
import { RuntimePortTransport } from "../../../packages/widget/src/transports/runtime-port.js";

if (window.top === window && !document.getElementById(TAG) && !document.querySelector(TAG)) {
  const transport = new RuntimePortTransport((info) => browser.runtime.connect(info));
  mountTricareAssistant(transport);
}
