// Static checks on the systemd units that scripts/setup.sh writes. setup.sh only runs on the
// server, so these guard the security-relevant directives against silent regressions.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const SETUP = readFileSync(join(REPO, "scripts", "setup.sh"), "utf8");

/** Body of the heredoc written by `sudo tee <path> ... <<'TAG'` / `<<TAG`. */
function heredocFor(path) {
  const esc = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = SETUP.match(new RegExp(`tee ${esc} >/dev/null <<'?(\\w+)'?\\n([\\s\\S]*?)\\n\\1\\n`));
  assert.ok(m, `no heredoc for ${path} in setup.sh`);
  return m[2];
}

/** [Service] directives as name -> list of values. */
function serviceDirectives(unit) {
  const svc = unit.split(/^\[Service\]$/m)[1]?.split(/^\[/m)[0];
  assert.ok(svc, "unit has no [Service] section");
  const out = new Map();
  for (const line of svc.split("\n")) {
    const m = line.match(/^([A-Za-z]+)=(.*)$/);
    if (!m) continue;
    if (!out.has(m[1])) out.set(m[1], []);
    out.get(m[1]).push(m[2]);
  }
  return out;
}

test("backup unit: sandboxed like the main service", () => {
  const d = serviceDirectives(heredocFor("/etc/systemd/system/cumulus-id-backup.service"));
  assert.deepEqual(d.get("User"), ["cumulusid"]);
  assert.deepEqual(d.get("Group"), ["cumulusid"]);
  assert.deepEqual(d.get("UMask"), ["0077"]);
  assert.deepEqual(d.get("NoNewPrivileges"), ["true"]);
  assert.deepEqual(d.get("ProtectSystem"), ["strict"]);
  assert.deepEqual(d.get("ProtectHome"), ["true"]);
  assert.deepEqual(d.get("PrivateTmp"), ["true"]);
  const rw = (d.get("ReadWritePaths") ?? []).join(" ").split(/\s+/);
  assert.ok(rw.includes("/var/lib/cumulus-id/backups"), "backups dir must stay writable");
  assert.ok(rw.includes("/run/postgresql"), "pg_dump needs the Postgres socket");
  assert.ok(!rw.includes("/var/lib/cumulus-id"), "only the backups subdir, not the whole data dir");
});

test("backup unit: master key copy in /run is removed after every run", () => {
  const d = serviceDirectives(heredocFor("/etc/systemd/system/cumulus-id-backup.service"));
  assert.ok((d.get("ExecStartPre") ?? []).some((v) => v.includes("/run/inf512-master-key")));
  assert.ok((d.get("ExecStopPost") ?? []).some((v) => /^\+\/bin\/rm -f \/run\/inf512-master-key$/.test(v)),
    "ExecStopPost must run as root (+) and delete the key copy");
});

test("backup check unit: daily, keyless, read-only, after the backup", () => {
  const unit = heredocFor("/etc/systemd/system/cumulus-id-backup-check.service");
  const d = serviceDirectives(unit);
  assert.deepEqual(d.get("User"), ["cumulusid"]);
  assert.deepEqual(d.get("ProtectSystem"), ["strict"]);
  assert.deepEqual(d.get("PrivateNetwork"), ["true"]);
  assert.deepEqual(d.get("NoNewPrivileges"), ["true"]);
  assert.equal(d.get("ReadWritePaths"), undefined, "the check must not be able to write backups");
  assert.ok(!unit.includes("master-key"), "the check must not be given the master key");
  assert.match(d.get("ExecStart")[0], /inf512-backup\.mjs status 26$/);
  assert.match(unit, /^After=cumulus-id-backup\.service$/m);

  const at = (name) => heredocFor(`/etc/systemd/system/${name}`).match(/^OnCalendar=\*-\*-\* (\S+) UTC$/m)[1];
  assert.ok(at("cumulus-id-backup-check.timer") > at("cumulus-id-backup.timer"), "check runs after the backup");
  assert.match(SETUP, /systemctl enable --now cumulus-id-backup-check\.timer/);
});

test("main unit keeps its hardening", () => {
  const d = serviceDirectives(heredocFor("/etc/systemd/system/cumulus-id.service"));
  assert.deepEqual(d.get("User"), ["cumulusid"]);
  assert.deepEqual(d.get("NoNewPrivileges"), ["true"]);
  assert.deepEqual(d.get("ProtectSystem"), ["strict"]);
  assert.deepEqual(d.get("PrivateTmp"), ["true"]);
  assert.deepEqual(d.get("UMask"), ["0077"]);
});

test("main unit: the app exchanges packets with this server only", () => {
  const d = serviceDirectives(heredocFor("/etc/systemd/system/cumulus-id.service"));
  assert.deepEqual(d.get("IPAddressDeny"), ["any"]);
  assert.deepEqual(d.get("IPAddressAllow"), ["localhost"], "a second entry would open a way out");
});

for (const [unit, families] of [
  ["cumulus-id.service", "AF_UNIX AF_INET AF_INET6 AF_NETLINK"],
  ["cumulus-id-backup.service", "AF_UNIX"],
  ["cumulus-id-backup-check.service", "AF_UNIX"],
  ["cumulus-id-cert-check.service", "AF_UNIX AF_INET AF_INET6"],
]) {
  test(`${unit}: no capabilities, devices or kernel access; syscall allow-list`, () => {
    const d = serviceDirectives(heredocFor(`/etc/systemd/system/${unit}`));
    const want = {
      CapabilityBoundingSet: "", AmbientCapabilities: "", NoNewPrivileges: "true",
      PrivateDevices: "true", ProtectKernelTunables: "true", ProtectKernelModules: "true",
      ProtectKernelLogs: "true", ProtectControlGroups: "true", ProtectClock: "true",
      ProtectHostname: "true", ProtectProc: "invisible", ProtectHome: "true",
      RestrictNamespaces: "true", RestrictRealtime: "true", RestrictSUIDSGID: "true",
      LockPersonality: "true", SystemCallArchitectures: "native",
      SystemCallFilter: "@system-service", SystemCallErrorNumber: "EPERM",
      RestrictAddressFamilies: families,
    };
    // Exactly one value each: a later repeat would widen or reset the setting.
    for (const [name, value] of Object.entries(want)) assert.deepEqual(d.get(name), [value], name);
    assert.equal(d.get("MemoryDenyWriteExecute"), undefined, "Node's JIT cannot run under it");
  });
}

test("secret files are created owner-only", () => {
  assert.match(SETUP, /^MASTER_KEY=\/etc\/cumulus-id\/inf512-master-key$/m);
  assert.match(SETUP, /sudo sh -c "umask 077; rm -f \$MASTER_KEY\.new && [^\n]*node -e [^\n]*> \$MASTER_KEY\.new && [^\n]*mv -f \$MASTER_KEY\.new \$MASTER_KEY"/);
  assert.match(SETUP, /sudo chmod 600 \/etc\/cumulus-id\/inf512-master-key/);
  assert.match(SETUP, /sudo chmod 600 \/etc\/cumulus-id\/oidc-signing-key\.jwk/);
  assert.match(SETUP, /sudo chmod 600 \/etc\/cumulus-id\/env/);
});
