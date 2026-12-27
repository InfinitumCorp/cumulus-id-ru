// Runs the analytics guard of scripts/setup.sh against a fake release, with a stubbed sudo: a release
// that loads or contacts Amplitude must be refused, and so must one that cannot be searched.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const SETUP = readFileSync(join(REPO, "scripts", "setup.sh"), "utf8");
const GUARD = SETUP.match(/^# No analytics on the Russia server[\s\S]*?(?=^# OpenID Connect signing key)/m)?.[0];
const skip = process.platform !== "linux" && "needs bash and GNU grep, as on the server";

/** Runs the guard over a release holding the given files; `null` leaves the release out. */
function run(files) {
  assert.ok(GUARD, "analytics guard not found in setup.sh");
  const dir = mkdtempSync(join(tmpdir(), "cid-analytics-"));
  try {
    writeFileSync(join(dir, "sudo"), '#!/bin/sh\nexec "$@"\n');
    chmodSync(join(dir, "sudo"), 0o755);
    const rel = join(dir, "rel");
    for (const [file, body] of Object.entries(files ?? {})) {
      mkdirSync(dirname(join(rel, file)), { recursive: true });
      writeFileSync(join(rel, file), body);
    }
    const r = spawnSync("bash", ["-c", `set -euo pipefail\nSHA=abc123\nREL="${rel}"\n${GUARD}echo PASSED\n`], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
    });
    return { code: r.status, passed: r.stdout.includes("PASSED"), err: r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CLEAN = {
  "apps/spectre/src/server/main.ts": "server.listen(port);\n",
  "apps/spectre/public/index.html": '<script src="/app.js" defer></script>\n',
  // An audio term, not the analytics vendor.
  "packages/hrvst/src/sensor.ts": "/** Loudness in dB from an RMS amplitude where full scale is 1.0. */\n",
  "apps/spectre/node_modules/x/index.js": "// https://api.amplitude.com\n",
  "apps/firm-wallet/package.json": '{"dependencies":{"@amplitude/analytics-browser":"2.52.0"}}\n',
};

test("setup.sh accepts a release with no analytics in what the service runs", { skip }, () => {
  const r = run(CLEAN);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.passed);
});

test("setup.sh refuses a release that loads or contacts Amplitude", { skip }, () => {
  const cases = {
    "apps/spectre/public/index.html": '<script src="/amplitude.vendor.js" defer></script>\n',
    "apps/spectre/public/amplitude-boot.js": "globalThis.initInfinitumAmplitude('key');\n",
    "apps/spectre/src/server/static-policy.ts": "connect-src 'self' https://api2.amplitude.com;\n",
    "apps/spectre/package.json": '{"dependencies":{"@amplitude/analytics-browser":"2.52.0"}}\n',
    "packages/ui/src/track.ts": 'const url = "https://API.Amplitude.com/2/httpapi";\n',
  };
  for (const [file, body] of Object.entries(cases)) {
    const r = run({ ...CLEAN, [file]: body });
    assert.equal(r.code, 1, `${file}: ${r.err}`);
    assert.ok(!r.passed, file);
    assert.ok(r.err.includes(file), `names ${file}: ${r.err}`);
  }
});

test("setup.sh refuses a release it cannot search", { skip }, () => {
  const r = run(null);
  assert.equal(r.code, 1, r.err);
  assert.ok(!r.passed);
});

test("the analytics guard runs before anything from the release is used or switched in", () => {
  const guard = SETUP.indexOf("# No analytics on the Russia server");
  assert.ok(guard > 0);
  assert.ok(guard < SETUP.indexOf('"$REL/apps/spectre/scripts/generate-oidc-key.mjs"'));
  assert.ok(guard < SETUP.indexOf('sudo ln -sfn "$REL" /opt/cumulus-id/current'));
});
