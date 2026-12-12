// scripts/setup.sh downloads the backup sealer (scripts/inf512-backup.mjs + third_party/inf512-v1)
// from this repo at the commit pinned in INF512_SRC_SHA. If the sealer changes but the pin does
// not, the server silently keeps running the old code. This test compares the pinned tree with
// the working tree. It skips the comparison when the pinned commit is not in the local clone
// (for example a shallow clone), unless REQUIRE_SEALER_PIN=1 (set in CI), where it fails.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const SETUP = readFileSync(join(REPO, "scripts", "setup.sh"), "utf8");
const SEALER_PATHS = ["scripts/inf512-backup.mjs", "third_party/inf512-v1"];
const REQUIRE = process.env.REQUIRE_SEALER_PIN === "1";

function git(...args) {
  return execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function pinnedSha() {
  const m = SETUP.match(/^INF512_SRC_SHA=([0-9a-f]+)$/m);
  assert.ok(m, "INF512_SRC_SHA not found in setup.sh");
  return m[1];
}

test("INF512_SRC_SHA is a full 40-hex commit id and is used for the download", () => {
  const sha = pinnedSha();
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.match(SETUP, /codeload\.github\.com\/InfinitumCorp\/cumulus-id-ru\/tar\.gz\/\$INF512_SRC_SHA/);
  assert.match(SETUP, /INF512_REL=\/opt\/cumulus-id\/inf512\/\$INF512_SRC_SHA/);
});

test("sealer at the pinned commit matches the working tree", (t) => {
  const sha = pinnedSha();
  try {
    git("cat-file", "-e", `${sha}^{commit}`);
  } catch {
    const msg = `pinned commit ${sha} not in local clone`;
    if (REQUIRE) assert.fail(`${msg} (REQUIRE_SEALER_PIN=1: use a full clone, fetch-depth: 0)`);
    t.skip(msg);
    return;
  }
  let diff;
  try {
    diff = git("diff", "--stat", sha, "--", ...SEALER_PATHS);
  } catch (e) {
    if (REQUIRE) assert.fail(`git diff unavailable: ${e.message}`);
    t.skip(`git diff unavailable: ${e.message}`);
    return;
  }
  assert.equal(diff.trim(), "", `sealer changed since pinned ${sha}; move INF512_SRC_SHA:\n${diff}`);
});
