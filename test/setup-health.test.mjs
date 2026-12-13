// Runs the release switch and post-restart health check taken from scripts/setup.sh with stubbed
// curl, sudo and sleep: a service that does not answer must fail the script and roll back.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const SETUP = readFileSync(join(REPO, "scripts", "setup.sh"), "utf8");
const skip = process.platform === "win32" && "needs POSIX command stubs";

// curl answers according to the release that `current` points at: $STUB_DIR/releases/<name>/codes
// holds "<root> <discovery>". Like real curl it prints 000 and exits non-zero when nothing is
// listening. The URL is the last argument. sudo runs the file commands for real, inside $STUB_DIR.
const STUBS = {
  curl: `#!/bin/sh
for url; do :; done
read -r root discovery < "$STUB_DIR/current/codes"
case "$url" in */.well-known/openid-configuration) code=$discovery ;; *) code=$root ;; esac
printf '%s' "$code"
[ "$code" != 000 ] || exit 7
`,
  sudo: `#!/bin/sh
case "$1" in
  journalctl) echo "stub journal line" ;;
  systemctl) echo "$2" >> "$STUB_DIR/systemctl.log"; [ "$2" != restart ] || exit "$STUB_RESTART" ;;
  ln|readlink|test) exec "$@" ;;
esac
`,
  sleep: "#!/bin/sh\n",
};

// The two parts of setup.sh under test: switching `current`, then restart and health check.
const SWITCH = SETUP.match(/^PREV=[\s\S]*?(?=^log "code )/m)?.[0];
const HEALTH = SETUP.match(/^http_code\(\) [\s\S]*?(?=^log "storage:)/m)?.[0];

// next/prev are the "<root> <discovery>" codes of the new and the previously current release.
function run(next, { prev, same = false, restart = 0 } = {}) {
  assert.ok(SWITCH && HEALTH, "switch or health block not found in setup.sh");
  const dir = mkdtempSync(join(tmpdir(), "cid-health-"));
  try {
    for (const [name, body] of Object.entries(STUBS)) {
      writeFileSync(join(dir, name), body);
      chmodSync(join(dir, name), 0o755);
    }
    const release = (name, codes) => {
      const rel = join(dir, "releases", name);
      mkdirSync(join(rel, "apps", "spectre", "src", "server"), { recursive: true });
      writeFileSync(join(rel, "apps", "spectre", "src", "server", "main.ts"), "");
      writeFileSync(join(rel, "codes"), `${codes}\n`);
      return rel;
    };
    const rel = release("new", next);
    const old = prev ? release("old", prev) : same ? rel : undefined;
    if (old) symlinkSync(old, join(dir, "current"));
    const script = `set -euo pipefail\nPORT=3000\nSHA=new\nREL=${rel}\nlog() { echo "[cumulus-id] $*"; }\n${SWITCH}${HEALTH}echo REACHED-NGINX\n`
      .replaceAll("/opt/cumulus-id/current", join(dir, "current"));
    const r = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, STUB_DIR: dir, STUB_RESTART: String(restart) },
    });
    const log = join(dir, "systemctl.log");
    return {
      code: r.status,
      out: r.stdout,
      err: r.stderr,
      current: basename(readlinkSync(join(dir, "current"))),
      systemctl: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("setup.sh carries on when the restarted service answers", { skip }, () => {
  const r = run("200 200", { prev: "200 200" });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /local \/: 200\n/);
  assert.match(r.out, /local discovery: 200\n/);
  assert.match(r.out, /REACHED-NGINX/);
  assert.equal(r.current, "new");
  assert.deepEqual(r.systemctl, ["restart"]);
});

test("setup.sh fails with the journal tail when the service does not answer", { skip }, () => {
  for (const codes of ["000 000", "502 200", "200 404"]) {
    const r = run(codes);
    assert.equal(r.code, 1, `${codes}: ${r.out}${r.err}`);
    assert.match(r.out, new RegExp(`local /: ${codes.split(" ")[0]}\\n`));
    assert.match(r.err, /FAILED: cumulus-id does not answer/);
    assert.match(r.err, /stub journal line/);
    assert.ok(!r.out.includes("REACHED-NGINX"));
  }
});

test("setup.sh rolls back to the previous release, also when the restart itself fails", { skip }, () => {
  for (const restart of [0, 1]) {
    const r = run("502 502", { prev: "200 200", restart });
    assert.equal(r.code, 1, r.out + r.err);
    assert.equal(r.current, "old");
    assert.deepEqual(r.systemctl, ["restart", "reset-failed", "restart"]);
    assert.match(r.err, /rolled back: the previous release answers/);
    assert.ok(!r.out.includes("REACHED-NGINX"));
  }
});

test("setup.sh says the service is down when the previous release does not answer either", { skip }, () => {
  const r = run("502 502", { prev: "000 000" });
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(r.current, "old");
  assert.match(r.err, /the service is down/);
});

test("setup.sh does not roll back on a first install or a re-run of the same release", { skip }, () => {
  for (const same of [false, true]) {
    const r = run("502 502", { same });
    assert.equal(r.code, 1, r.out + r.err);
    assert.equal(r.current, "new");
    assert.deepEqual(r.systemctl, ["restart"]);
    assert.match(r.err, /no other earlier release/);
  }
});
