// esbuild bundles .css imports with the "text" loader (see tools/build-ext/build.ts).
declare module "*.css" { const css: string; export default css; }
