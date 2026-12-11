// Stable import shim for this repo's callers. Re-exports the vendored, unmodified
// inf512-v1 reference implementation (see UPSTREAM.md). Adds no logic.
export * from "./dist/src/index.js";
export * as web from "./dist/src/web.js";
