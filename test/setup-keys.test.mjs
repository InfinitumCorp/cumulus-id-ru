// Runs the two key-generation blocks of scripts/setup.sh (OIDC signing key and backup master key)
// in a temp dir with stubbed sudo and node. A generation that dies must never leave a key file that
// later runs keep, and an existing key must never be replaced.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const SETUP = readFileSync(join(REPO, "scripts", "setup.sh"), "utf8");
const skip = process.platform !== "linux" && "needs a POSIX shell, as on the server";

const OIDC = SETUP.match(/^# OpenID Connect signing key[\s\S]*?(?=^# Settings)/m)?.[0];
const MASTER = SETUP.match(/^# inf512-v1 master key[\s\S]*?(?=^# Backup sealer)/m)?.[0];

// NODE_MODE: ok runs the real node; fail dies with no output; short writes part of a key.
// For the OIDC generator the output path is the last argument.
const NODE_STUB = `#!/bin/sh
echo generate >> "$STUB_DIR/calls.log"
[ "$NODE_MODE" = fail ] && exit 1
if [ "$1" = -e ]; then
  [ "$NODE_MODE" = short ] && { printf abc; exit 0; }
  exec "${process.execPath}" "$@"
fi
printf '{"kty":"stub"}' > "$2"
`;

function withFixture(body) {
  const dir = mkdtempSync(join(tmpdir(), "cid-keys-"));
  try {
    writeFileSync(join(dir, "node"), NODE_STUB);
    writeFileSync(join(dir, "sudo"), '#!/bin/sh\nexec "$@"\n');
    chmodSync(join(dir, "node"), 0o755);
    chmodSync(join(dir, "sudo"), 0o755);
    mkdirSync(join(dir, "etc"));
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs one block of setup.sh with its server paths moved into the fixture dir. */
function run(dir, block, mode = "ok") {
  assert.ok(block, "key block not found in setup.sh");
  rmSync(join(dir, "calls.log"), { force: true });
  const script = `set -euo pipefail\nREL=/rel\n${block}echo DONE\n`
    .replaceAll("/usr/local/bin/node", join(dir, "node"))
    .replaceAll("/etc/cumulus-id", join(dir, "etc"))
    .replaceAll("/var/lib/cumulus-id", join(dir, "data"));
  const r = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, STUB_DIR: dir, NODE_MODE: mode },
  });
  return { code: r.status, out: r.stdout + r.stderr, generated: existsSync(join(dir, "calls.log")) };
}

const read = (path) => readFileSync(path, "utf8");

test("setup.sh never leaves an empty or short backup master key behind", { skip }, () => {
  for (const mode of ["fail", "short"]) {
    withFixture((dir) => {
      const key = join(dir, "etc", "inf512-master-key");
      const first = run(dir, MASTER, mode);
      assert.notEqual(first.code, 0, `${mode}: ${first.out}`);
      assert.ok(!first.out.includes("DONE"));
      assert.ok(!existsSync(key), `${mode}: no key file`);

      const second = run(dir, MASTER);
      assert.equal(second.code, 0, second.out);
      assert.match(read(key), /^[0-9a-f]{128}$/);
      assert.equal(statSync(key).mode & 0o777, 0o600);
      assert.ok(!second.out.includes(read(key)), "key is not printed");
      assert.ok(!existsSync(`${key}.new`));
    });
  }
});

test("setup.sh replaces an empty master key and keeps an existing one", { skip }, () => {
  withFixture((dir) => {
    const key = join(dir, "etc", "inf512-master-key");
    writeFileSync(key, "");
    assert.equal(run(dir, MASTER).code, 0);
    const made = read(key);
    assert.match(made, /^[0-9a-f]{128}$/);
    const again = run(dir, MASTER);
    assert.equal(again.code, 0, again.out);
    assert.equal(again.generated, false);
    assert.equal(read(key), made);
  });
});

test("setup.sh makes no new master key while sealed backups exist", { skip }, () => {
  for (const contents of [null, ""]) {
    withFixture((dir) => {
      const key = join(dir, "etc", "inf512-master-key");
      if (contents !== null) writeFileSync(key, contents);
      mkdirSync(join(dir, "data", "backups"), { recursive: true });
      writeFileSync(join(dir, "data", "backups", "cumulus_id-20261212.dump.inf5"), "sealed");
      const r = run(dir, MASTER);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /sealed backups exist/);
      assert.equal(r.generated, false);
      assert.equal(existsSync(key) ? read(key) : null, contents);
    });
  }
});

test("setup.sh fails on a signing key that was not generated and redoes an empty one", { skip }, () => {
  withFixture((dir) => {
    const key = join(dir, "etc", "oidc-signing-key.jwk");
    const first = run(dir, OIDC, "fail");
    assert.equal(first.code, 1, first.out);
    assert.match(first.out, /signing key was not generated/);
    writeFileSync(key, "");
    const second = run(dir, OIDC);
    assert.equal(second.code, 0, second.out);
    assert.equal(read(key), '{"kty":"stub"}');
    const third = run(dir, OIDC, "fail");
    assert.equal(third.code, 0, third.out);
    assert.equal(third.generated, false);
  });
});
