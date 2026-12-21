/**
 * Build the Firefox extension + dev-harness bundle.
 *
 *   npx tsx tools/build-ext/build.ts            -> apps/extension/build/
 *
 * Output:
 *   background.js, content.js, options.js   (extension)
 *   inpage.js                                (dev harness: window.TricareAssistantDev.mount)
 *   manifest.json, options.html/.css, icons/, data/chunks.json + data/manifest.json
 *
 * The index comes from data/index/ when present, else the widget fixture
 * (packages/widget/dev/fixture-index/).
 */
import { build, type BuildOptions } from "esbuild";
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const EXT = join(ROOT, "apps", "extension");
const OUT = join(EXT, "build");
const REAL_INDEX = join(ROOT, "data", "index");
const FIXTURE_INDEX = join(ROOT, "packages", "widget", "dev", "fixture-index");

const useReal = existsSync(join(REAL_INDEX, "chunks.json")) && existsSync(join(REAL_INDEX, "manifest.json"));
const INDEX = useReal ? REAL_INDEX : FIXTURE_INDEX;

rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, "data"), { recursive: true });

const common: BuildOptions = {
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["firefox128", "chrome120"],
  loader: { ".css": "text" },
  sourcemap: false,
  minify: false,
  legalComments: "none",
  logLevel: "warning",
  charset: "utf8",
};

const t0 = Date.now();
await Promise.all([
  build({ ...common, entryPoints: [join(EXT, "src", "background.ts")], outfile: join(OUT, "background.js") }),
  build({ ...common, entryPoints: [join(EXT, "src", "content.ts")], outfile: join(OUT, "content.js") }),
  build({ ...common, entryPoints: [join(EXT, "src", "options.ts")], outfile: join(OUT, "options.js") }),
  build({
    ...common,
    entryPoints: [join(ROOT, "packages", "widget", "dev", "inpage.ts")],
    outfile: join(OUT, "inpage.js"),
    // host pages may polyfill Set/Map/Array.from badly; use native ones (see file)
    inject: [join(ROOT, "packages", "widget", "dev", "native-globals.js")],
  }),
]);

for (const f of ["manifest.json", "options.html", "options.css", "icons"]) cpSync(join(EXT, f), join(OUT, f), { recursive: true });
for (const f of ["chunks.json", "manifest.json"]) cpSync(join(INDEX, f), join(OUT, "data", f));

const kb = (f: string) => `${(statSync(join(OUT, f)).size / 1024).toFixed(0)} KB`;
console.log(`built apps/extension/build in ${Date.now() - t0} ms`);
console.log(`  index: ${useReal ? "data/index (real)" : "packages/widget/dev/fixture-index (FIXTURE)"} · chunks.json ${kb("data/chunks.json")}`);
for (const f of ["background.js", "content.js", "options.js", "inpage.js"]) console.log(`  ${f.padEnd(14)} ${kb(f)}`);
