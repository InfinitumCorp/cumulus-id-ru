// scripts/setup.sh reaches the server as `ssh ... 'bash -s' < scripts/setup.sh`, so the script itself is
// on stdin: a command that reads stdin must not swallow the steps after it, and a copy cut off on the
// way must not run at all. The whole script is piped to bash, with a stubbed sudo that stops it at
// its second call, so nothing on this machine is changed.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const SETUP = readFileSync(new URL("../scripts/setup.sh", import.meta.url), "utf8");
const skip = process.platform === "win32" && "needs POSIX command stubs";

// The first call reads all of stdin, as apt-get and its hooks may. The second ends the run.
const SUDO = `#!/bin/sh
echo "$*" >> "$STUB_DIR/sudo.log"
[ "$(wc -l < "$STUB_DIR/sudo.log")" -eq 1 ] || exit 7
cat >/dev/null
`;

function pipeToBash(script) {
  const dir = mkdtempSync(join(tmpdir(), "cid-stdin-"));
  try {
    writeFileSync(join(dir, "sudo"), SUDO);
    chmodSync(join(dir, "sudo"), 0o755);
    const r = spawnSync("bash", ["-s"], {
      input: script,
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, STUB_DIR: dir, TMPDIR: dir },
    });
    const log = join(dir, "sudo.log");
    return {
      code: r.status,
      err: r.stderr,
      calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("setup.sh piped to bash goes on after a command that reads stdin", { skip }, () => {
  const r = pipeToBash(SETUP);
  assert.equal(r.calls.length, 2, `the rest of the script was swallowed (exit ${r.code}) ${r.err}`);
  assert.equal(r.code, 7, r.err);
});

test("setup.sh cut off on the way to the server runs nothing", { skip }, () => {
  const lines = SETUP.split("\n");
  for (const fraction of [0.1, 0.5, 0.9]) {
    const r = pipeToBash(`${lines.slice(0, Math.floor(lines.length * fraction)).join("\n")}\n`);
    assert.notEqual(r.code, 0, `${fraction}: ${r.err}`);
    assert.deepEqual(r.calls, [], `${fraction}: ran part of the script`);
  }
});

test("setup.sh ends inside the block that bash reads whole", { skip }, () => {
  assert.match(SETUP, /\nexit 0\n\} <\/dev\/null\n$/);
});
