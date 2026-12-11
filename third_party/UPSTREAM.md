# Vendored: InfinitumCorp/infinitum-crypto (inf512-v1)

- **Upstream repo**: https://github.com/InfinitumCorp/infinitum-crypto
- **Branch**: `feat/inf512-v1`
- **Commit SHA**: `6d7b7751354059ee594cf3635e9cdf07780da371`
- **Vendored paths**:
  - `node/`  ← upstream `src/` (`format.ts`, `index.ts`, `node.ts`, `web.ts`) — TypeScript, byte-identical
  - `dist/`  ← upstream `tsc` output of the same commit — what Node actually loads here
  - `vectors/inf512-v1.json` ← frozen cross-language known-answer vectors
- **Not vendored**: `android/`, `ios/`, `test/`, `scripts/`, upstream package files. This repo is a
  server-provisioning repo; it uses only the Node path and consumes `dist/`.

## Why dist/ is committed

The server runs the compiled JS directly (`node third_party/inf512-v1/dist/...js`) via systemd
units installed by `scripts/setup.sh`. Upstream does not publish an npm tarball, and only sources
are tracked in its git tree, so the `tsc` output of the pinned commit is vendored alongside the
sources to keep the server self-contained. Regenerate with upstream's own `npm run build` if the
pin ever moves; verify with `vectors/inf512-v1.json` before pushing.

The envelope format (`INF5|1|alg|kdf|flags|salt|nonce-or-tweak|ct|tag-or-mac`) is FROZEN.
Do not edit anything in this directory by hand.

## Minimal import shim

`cumulus-id-crypto.mjs` in this directory re-exports the upstream functions unchanged (a single
`export * from "./dist/src/index.js"`) purely so callers can use a stable local module name;
it adds no logic. The frozen primitives all come from `dist/src/node.js`.
