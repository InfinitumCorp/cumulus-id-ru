// Runs the two download-and-install blocks of scripts/setup.sh (the service release and the backup
// sealer) against a local tarball, with stubbed curl and sudo. A run that dies halfway must be redone
// by the next one, and only the wanted directories of this repo must be extracted for the sealer.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const SETUP = readFileSync(join(REPO, "scripts", "setup.sh"), "utf8");
const skip = process.platform !== "linux" && "needs GNU tar, as on the server";

// curl streams the fixture tarball, then fails if asked to (a connection dropped late). sudo runs the
// file commands for real inside $STUB_DIR; `sudo env ... npx` is the dependency install.
const STUBS = {
  curl: `#!/bin/sh
echo download >> "$STUB_DIR/calls.log"
cat "$STUB_DIR/src.tar.gz"
exit "$STUB_CURL"
`,
  sudo: `#!/bin/sh
case "$1" in
  env) echo install >> "$STUB_DIR/calls.log"; exit "$STUB_NPX" ;;
  chown) ;;
  test|touch|rm|mkdir|tar|chmod) exec "$@" ;;
  *) echo "unexpected sudo $1" >&2; exit 99 ;;
esac
`,
};

const RELEASE = SETUP.match(/^REL=[\s\S]*?(?=^log "code )/m)?.[0];
const SEALER = SETUP.match(/^INF512_REL=[\s\S]*?(?=^sudo ln -sfn "\$INF512_REL")/m)?.[0];

const FILES = [
  "apps/spectre/src/server/main.ts",
  "scripts/inf512-backup.mjs",
  "third_party/inf512-v1/ref.mjs",
  "test/fixtures/scripts/nested.mjs",
  "README.md",
];

function withFixture(body) {
  const dir = mkdtempSync(join(tmpdir(), "cid-install-"));
  try {
    for (const [name, script] of Object.entries(STUBS)) {
      writeFileSync(join(dir, name), script);
      chmodSync(join(dir, name), 0o755);
    }
    // GitHub tarballs put everything under one "<repo>-<sha>" directory.
    for (const file of FILES) {
      const path = join(dir, "src", "repo-abc123", file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "x\n");
    }
    const tar = spawnSync("tar", ["-czf", join(dir, "src.tar.gz"), "-C", join(dir, "src"), "repo-abc123"]);
    assert.equal(tar.status, 0, String(tar.stderr));
    mkdirSync(join(dir, "opt", "releases"), { recursive: true });
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs one block of setup.sh with /opt/cumulus-id moved into the fixture dir. */
function run(dir, block, { curl = 0, npx = 0 } = {}) {
  assert.ok(block, "install block not found in setup.sh");
  rmSync(join(dir, "calls.log"), { force: true });
  const script = `set -euo pipefail\nSHA=abc123\nPNPM_VERSION=0.0.0\nINF512_SRC_SHA=abc123\n${block}echo INSTALLED\n`
    .replaceAll("/opt/cumulus-id", join(dir, "opt"));
  const r = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, STUB_DIR: dir, STUB_CURL: String(curl), STUB_NPX: String(npx) },
  });
  const log = join(dir, "calls.log");
  return {
    code: r.status,
    out: r.stdout + r.stderr,
    calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
  };
}

test("setup.sh redoes a release whose download or dependency install did not finish", { skip }, () => {
  for (const [failure, calls] of [[{ npx: 1 }, ["download", "install"]], [{ curl: 18 }, ["download"]]]) {
    withFixture((dir) => {
      const rel = join(dir, "opt", "releases", "abc123");
      const first = run(dir, RELEASE, failure);
      assert.notEqual(first.code, 0, first.out);
      assert.ok(!first.out.includes("INSTALLED"));
      assert.ok(existsSync(join(rel, "apps/spectre/src/server/main.ts")), "half-installed release has main.ts");
      assert.ok(existsSync(`${rel}.partial`));

      writeFileSync(join(rel, "leftover"), "");
      const second = run(dir, RELEASE);
      assert.equal(second.code, 0, second.out);
      assert.deepEqual(second.calls, ["download", "install"], `after ${calls.join("+")}`);
      assert.ok(!existsSync(join(rel, "leftover")), "starts from an empty release dir");
      assert.ok(!existsSync(`${rel}.partial`));

      const third = run(dir, RELEASE);
      assert.equal(third.code, 0, third.out);
      assert.deepEqual(third.calls, [], "a complete release is left alone");
    });
  }
});

test("setup.sh installs only scripts and third_party for the backup sealer", { skip }, () => {
  withFixture((dir) => {
    const rel = join(dir, "opt", "inf512", "abc123");
    const r = run(dir, SEALER);
    assert.equal(r.code, 0, r.out);
    assert.ok(existsSync(join(rel, "scripts/inf512-backup.mjs")));
    assert.ok(existsSync(join(rel, "third_party/inf512-v1/ref.mjs")));
    for (const extra of ["README.md", "test", "apps", "fixtures"]) assert.ok(!existsSync(join(rel, extra)), extra);
    assert.ok(!existsSync(`${rel}.partial`));
    assert.deepEqual(run(dir, SEALER).calls, []);
  });
});

test("setup.sh redoes a backup sealer whose download did not finish", { skip }, () => {
  withFixture((dir) => {
    const rel = join(dir, "opt", "inf512", "abc123");
    const first = run(dir, SEALER, { curl: 18 });
    assert.notEqual(first.code, 0, first.out);
    assert.ok(existsSync(`${rel}.partial`));
    const second = run(dir, SEALER);
    assert.equal(second.code, 0, second.out);
    assert.deepEqual(second.calls, ["download"]);
    assert.ok(!existsSync(`${rel}.partial`));
  });
});

test("setup.sh removes its temporary directory however it ends", { skip }, () => {
  const head = SETUP.match(/^TMP=\$\(mktemp -d\)\n(?:trap .*\n)?/m)?.[0];
  assert.ok(head, "mktemp line not found in setup.sh");
  for (const [end, status] of [["true", 0], ["false", 1], ["exit 3", 3]]) {
    const dir = mkdtempSync(join(tmpdir(), "cid-tmp-"));
    try {
      const r = spawnSync("bash", ["-c", `set -euo pipefail\n${head}touch "$TMP/download"\n${end}\n`], {
        encoding: "utf8",
        env: { ...process.env, TMPDIR: dir },
      });
      assert.equal(r.status, status, r.stderr);
      assert.deepEqual(readdirSync(dir), [], end);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
