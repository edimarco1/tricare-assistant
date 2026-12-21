// esbuild `inject` for the IN-PAGE dev bundle only (build/inpage.js).
// Host pages can replace built-ins with old polyfills (tricare.mil ships a
// non-iterable `Set`), which breaks spread/for-of in the bundled pipeline.
// Free references to these identifiers in the bundle are rewritten by esbuild
// to the bindings below, taken from a clean same-origin iframe realm when the
// page's version is not native. The extension doesn't need this: content
// scripts and the background page have their own clean globals.
const isNative = (f) => typeof f === "function" && /\[native code\]/.test(Function.prototype.toString.call(f));
let realm = null;
function clean() {
  if (realm) return realm;
  try {
    const f = document.createElement("iframe");
    f.setAttribute("aria-hidden", "true");
    f.style.display = "none";
    (document.body || document.documentElement).appendChild(f);
    realm = f.contentWindow;
  } catch { realm = globalThis; }
  return realm;
}
// A polyfilled Symbol makes `[Symbol.iterator]()` methods invisible to native for-of/spread.
const symOk = isNative(globalThis.Symbol) && typeof globalThis.Symbol.iterator === "symbol";
const _Symbol = symOk ? globalThis.Symbol : clean().Symbol;
const iterOk = (C) => symOk && isNative(C) && isNative(C.prototype[_Symbol.iterator]);
const _Set = iterOk(globalThis.Set) ? globalThis.Set : clean().Set;
const _Map = iterOk(globalThis.Map) ? globalThis.Map : clean().Map;
const _Array = isNative(globalThis.Array.from) ? globalThis.Array : clean().Array;
export { _Symbol as Symbol, _Set as Set, _Map as Map, _Array as Array };
