// Runs the Node install block of scripts/setup.sh with /usr/local moved into a temp directory and a
// small local stand-in for the official tarball (stubbed curl and sudo).
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const SETUP = readFileSync(join(REPO, "scripts", "setup.sh"), "utf8");
const VERSION = SETUP.match(/^NODE_VERSION=(v\d+\.\d+\.\d+)$/m)?.[1];
const BLOCK = SETUP.match(/^# Node \(official build[\s\S]*?(?=^log "node )/m)?.[0];
const TARBALL = `node-${VERSION}-linux-x64.tar.xz`;
const skip = (process.platform !== "linux" && "needs GNU tar, as on the server") ||
  (spawnSync("xz", ["--version"]).status !== 0 && "needs xz");

const STUBS = {
  curl: `#!/bin/sh
while [ $# -gt 1 ]; do [ "$1" = -o ] && out=$2; shift; done
echo "$1" >> "$STUB_DIR/calls.log"
cp "$STUB_DIR/dist/\${1##*/}" "$out"
`,
  // STUB_TAR=1: the unpack dies after writing the node binary, before npm.
  sudo: `#!/bin/sh
if [ "$1" = tar ] && [ "$STUB_TAR" = 1 ]; then "$@" --wildcards '*/bin/node'; exit 2; fi
case "$1" in
  test|touch|rm|tar) exec "$@" ;;
  *) echo "unexpected sudo $1" >&2; exit 99 ;;
esac
`,
};

function put(path, content, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (mode) chmodSync(path, mode);
}

const nodeStub = (version) => `#!/bin/sh\necho ${version}\n`;

/** A prefix holding an older Node with files the new version no longer ships. */
function withFixture(body) {
  const dir = mkdtempSync(join(tmpdir(), "cid-node-"));
  try {
    for (const [name, script] of Object.entries(STUBS)) put(join(dir, name), script, 0o755);
    const src = join(dir, "src", `node-${VERSION}-linux-x64`);
    put(join(src, "bin", "node"), nodeStub(VERSION), 0o755);
    put(join(src, "lib/node_modules/npm/new.js"), "new\n");
    put(join(src, "include/node/node.h"), "new\n");
    mkdirSync(join(dir, "dist"));
    const tarball = join(dir, "dist", TARBALL);
    const tar = spawnSync("tar", ["-cJf", tarball, "-C", join(dir, "src"), `node-${VERSION}-linux-x64`]);
    assert.equal(tar.status, 0, String(tar.stderr));
    const sum = createHash("sha256").update(readFileSync(tarball)).digest("hex");
    writeFileSync(join(dir, "dist", "SHASUMS256.txt"), `${sum}  ${TARBALL}\n`);

    const prefix = join(dir, "usr");
    put(join(prefix, "bin/node"), nodeStub("v24.0.0"), 0o755);
    put(join(prefix, "lib/node_modules/npm/old.js"), "old\n");
    put(join(prefix, "lib/node_modules/corepack/old.js"), "old\n");
    put(join(prefix, "lib/node_modules/other/keep.js"), "keep\n");
    put(join(prefix, "include/node/old.h"), "old\n");
    body(dir, prefix);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function run(dir, { tarFails = false } = {}) {
  assert.ok(BLOCK, "Node install block not found in setup.sh");
  rmSync(join(dir, "calls.log"), { force: true });
  mkdirSync(join(dir, "tmp"), { recursive: true });
  const script = `set -euo pipefail\nTMP=${join(dir, "tmp")}\nNODE_VERSION=${VERSION}\n${BLOCK}echo INSTALLED\n`
    .replaceAll("/usr/local", join(dir, "usr"));
  const r = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, STUB_DIR: dir, STUB_TAR: tarFails ? "1" : "0" },
  });
  const log = join(dir, "calls.log");
  return { code: r.status, out: r.stdout + r.stderr, downloads: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0 };
}

test("the pinned Node is at least the Node 24 security release of 2026-12-07", () => {
  assert.ok(VERSION, "NODE_VERSION not found in setup.sh");
  const [major, minor] = VERSION.slice(1).split(".").map(Number);
  assert.equal(major, 24, "CI tests on Node 24");
  assert.ok(minor >= 24, `${VERSION} is older than v24.24.0`);
});

test("setup.sh upgrades Node without leaving files of the old version behind", { skip }, () => {
  withFixture((dir, prefix) => {
    const r = run(dir);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.downloads, 2);
    assert.ok(existsSync(join(prefix, "lib/node_modules/npm/new.js")));
    for (const gone of ["lib/node_modules/npm/old.js", "lib/node_modules/corepack", "include/node/old.h"]) {
      assert.ok(!existsSync(join(prefix, gone)), gone);
    }
    assert.ok(existsSync(join(prefix, "lib/node_modules/other/keep.js")), "other global packages stay");
    assert.equal(run(dir).downloads, 0, "the pinned version is left alone");
  });
});

test("setup.sh changes nothing when the Node tarball fails its checksum", { skip }, () => {
  withFixture((dir, prefix) => {
    writeFileSync(join(dir, "dist", "SHASUMS256.txt"), `${"0".repeat(64)}  ${TARBALL}\n`);
    const r = run(dir);
    assert.notEqual(r.code, 0, r.out);
    assert.ok(!r.out.includes("INSTALLED"));
    assert.ok(existsSync(join(prefix, "lib/node_modules/npm/old.js")));
    assert.equal(readFileSync(join(prefix, "bin/node"), "utf8"), nodeStub("v24.0.0"));
  });
});

test("setup.sh redoes a Node unpack that did not finish", { skip }, () => {
  withFixture((dir, prefix) => {
    const first = run(dir, { tarFails: true });
    assert.notEqual(first.code, 0, first.out);
    assert.equal(readFileSync(join(prefix, "bin/node"), "utf8"), nodeStub(VERSION), "node already reports the new version");
    assert.ok(!existsSync(join(prefix, "lib/node_modules/npm/new.js")));
    const second = run(dir);
    assert.equal(second.code, 0, second.out);
    assert.equal(second.downloads, 2);
    assert.ok(existsSync(join(prefix, "lib/node_modules/npm/new.js")));
    assert.ok(!existsSync(join(prefix, "lib/cumulus-id-node.partial")));
  });
});
