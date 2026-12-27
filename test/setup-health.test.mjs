// Runs the release switch and post-restart health check taken from scripts/setup.sh with stubbed
// curl, sudo and sleep: a service that does not answer must fail the script and roll back.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
  // "start" is the pre-deploy backup job: it writes today's sealed file unless told to fail.
  sudo: `#!/bin/sh
case "$1" in
  -u) shift 2; exec "$@" ;;
  journalctl) echo "stub journal line" ;;
  systemctl) echo "$2" >> "$STUB_DIR/systemctl.log"; [ "$2" != restart ] || exit "$STUB_RESTART"
    if [ "$2" = start ]; then
      [ "$STUB_BACKUP" = 0 ] || exit "$STUB_BACKUP"
      [ -z "$STUB_SEALED" ] || echo "$STUB_SEALED" > "$STUB_DIR/backups/cumulus_id-20261213.dump.inf5"
    fi ;;
  ln|readlink|test) exec "$@" ;;
esac
`,
  sleep: "#!/bin/sh\n",
  // Records what was flushed; fails on the file whose name ends in $STUB_SYNC_FAIL.
  sync: `#!/bin/sh
for path; do
  echo "$path" >> "$STUB_DIR/sync.log"
  if [ -n "$STUB_SYNC_FAIL" ]; then case "$path" in *"$STUB_SYNC_FAIL") exit 1 ;; esac; fi
done
`,
};

// The two parts of setup.sh under test: backup and switching `current`, then restart and health check.
const SWITCH = SETUP.match(/^PREV=[\s\S]*?(?=^# A deploy whose service)/m)?.[0];
const HEALTH = SETUP.match(/^http_code\(\) [\s\S]*?(?=^log "storage:)/m)?.[0];

// next/prev are the "<root> <discovery>" codes of the new and the previously current release.
function run(next, { prev, same = false, restart = 0, backup = 0, sealed = "sealed", kept, syncFail = "" } = {}) {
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
    const backups = join(dir, "backups");
    const predeploy = join(backups, "predeploy-new");
    mkdirSync(backups);
    if (kept) {
      mkdirSync(predeploy);
      writeFileSync(join(predeploy, "cumulus_id-20261213.dump.inf5"), kept);
    }
    const script = `set -euo pipefail\nPORT=3000\nSHA=new\nREL=${rel}\nlog() { echo "[cumulus-id] $*"; }\n${SWITCH}${HEALTH}echo REACHED-NGINX\n`
      .replaceAll("/opt/cumulus-id/current", join(dir, "current"))
      .replaceAll("/var/lib/cumulus-id/backups", backups);
    const r = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, STUB_DIR: dir, STUB_RESTART: String(restart), STUB_BACKUP: String(backup), STUB_SEALED: sealed, STUB_SYNC_FAIL: syncFail },
    });
    const log = join(dir, "systemctl.log");
    const copy = join(predeploy, "cumulus_id-20261213.dump.inf5");
    const syncLog = join(dir, "sync.log");
    return {
      synced: existsSync(syncLog)
        ? readFileSync(syncLog, "utf8").trim().split("\n").map((path) => path.replace(dir, ""))
        : [],
      copy: existsSync(copy) ? readFileSync(copy, "utf8").trim() : null,
      copyMode: existsSync(copy) ? statSync(copy).mode & 0o777 : null,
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
  assert.deepEqual(r.systemctl, ["start", "restart"]);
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
    assert.deepEqual(r.systemctl, ["start", "restart", "reset-failed", "restart"]);
    assert.match(r.err, /database is not rolled back; its backup from before this deploy is in .*predeploy-new/);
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

test("setup.sh keeps an owner-only copy of the pre-deploy backup outside the nightly prune", { skip }, () => {
  const r = run("200 200", { prev: "200 200" });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.copy, "sealed");
  assert.equal(r.copyMode, 0o600);
});

test("setup.sh does not let a retry overwrite the first pre-deploy copy", { skip }, () => {
  const r = run("200 200", { prev: "200 200", kept: "before any new code", sealed: "after a failed deploy" });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.copy, "before any new code");
});

test("setup.sh does not switch releases without a backup from before the deploy", { skip }, () => {
  for (const opts of [{ backup: 1 }, { sealed: "" }]) {
    const r = run("200 200", { prev: "200 200", ...opts });
    assert.equal(r.code, 1, r.out + r.err);
    assert.equal(r.current, "old");
    assert.deepEqual(r.systemctl, ["start"]);
    assert.match(r.err, /FAILED: no backup of the database before the deploy/);
    assert.equal(r.copy, null);
  }
});

const COPY = "/backups/predeploy-new/cumulus_id-20261213.dump.inf5";

test("setup.sh flushes the pre-deploy copy and its directories to disk before switching", { skip }, () => {
  const fresh = run("200 200", { prev: "200 200" });
  assert.equal(fresh.code, 0, fresh.out + fresh.err);
  assert.deepEqual(fresh.synced, [`${COPY}.tmp`, COPY, "/backups/predeploy-new", "/backups"]);
  // A copy left by an earlier run may never have reached the disk, so it is flushed again.
  const retry = run("200 200", { prev: "200 200", kept: "first" });
  assert.deepEqual(retry.synced, [COPY, "/backups/predeploy-new", "/backups"]);
});

test("setup.sh does not switch releases when the pre-deploy copy cannot be flushed", { skip }, () => {
  for (const syncFail of [".tmp", ".inf5", "/predeploy-new", "/backups"]) {
    const r = run("200 200", { prev: "200 200", syncFail });
    assert.equal(r.code, 1, `${syncFail}: ${r.out}${r.err}`);
    assert.equal(r.current, "old");
    assert.deepEqual(r.systemctl, ["start"]);
    assert.match(r.err, /FAILED: no backup of the database before the deploy/);
    // Unflushed contents never get the final name, which a retry would keep.
    if (syncFail === ".tmp") assert.equal(r.copy, null);
  }
});
