// Production-safe replacement for react/jsx-dev-runtime.
//
// Bun's bundler emits jsxDEV(type, props, key, isStaticChildren, source, self)
// call sites whenever --minify is on, regardless of NODE_ENV=production (bun
// issue: the minify path forces the dev JSX transform). With the real
// jsx-dev-runtime that means react.development.js is bundled and every JSX
// element allocates a _debugStack Error + _debugTask + _store + _debugInfo,
// which the ink tree retains — measured ~2-3MB/turn live-heap growth in
// interactive sessions (~500MB/h fleet-wide).
//
// Aliasing the module to the production runtime keeps the 6-arg call shape
// working (production jsx ignores the extra args) while dropping all dev-mode
// allocations.
import { Fragment, jsx, jsxs } from "react/jsx-runtime";

export { Fragment, jsx, jsxs };
export const jsxDEV = jsx;
