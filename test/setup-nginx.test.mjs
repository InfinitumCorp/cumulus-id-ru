// The nginx part of scripts/setup.sh: run install_site and the site configs it writes, with nginx,
// systemctl and sudo stubbed and /etc/nginx moved into a temp dir.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SETUP = readFileSync(new URL("../scripts/setup.sh", import.meta.url), "utf8");
const HOST = "ru-id.cumuluscloud.app";
const INSTALL_SITE = SETUP.match(/^install_site\(\) \{\n[\s\S]*?^\}$/m)?.[0];
const site = (name) => SETUP.match(new RegExp(`^install_site ${name} <<EOF\\n[\\s\\S]*?^EOF$`, "m"))?.[0];

/** Runs both site installs in order. `reject` names the site whose new config `nginx -t` refuses. */
function run(t, { reject = "", existing = {} } = {}) {
  assert.ok(INSTALL_SITE && site("default") && site("cumulus-id-russia"), "nginx steps not found in setup.sh");
  const dir = mkdtempSync(join(tmpdir(), "setup-nginx-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const available = join(dir, "nginx", "sites-available");
  const enabled = join(dir, "nginx", "sites-enabled");
  const bin = join(dir, "bin");
  for (const path of [available, enabled, bin, join(dir, "tmp")]) mkdirSync(path, { recursive: true });
  for (const [name, text] of Object.entries(existing)) {
    writeFileSync(join(available, name), text);
    symlinkSync(join(available, name), join(enabled, name));
  }
  const log = join(dir, "reloads.log");
  const stub = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("sudo", 'exec "$@"');
  stub("systemctl", `echo "$*" >> "${log}"`);
  // Both new configs contain "server_name"; the previous ones in these tests do not.
  stub("nginx", reject ? `! grep -qs server_name "${join(enabled, reject)}"` : "exit 0");

  const script = ["set -euo pipefail", `HOST=${HOST}`, "PORT=3000", `TMP=${join(dir, "tmp")}`,
    INSTALL_SITE, site("default"), site("cumulus-id-russia"), "echo finished"]
    .join("\n").replaceAll("/etc/nginx", join(dir, "nginx"));
  const result = spawnSync("/bin/bash", ["-c", script], {
    env: { PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8", timeout: 30_000,
  });
  const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null);
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    reloads: (read(log) ?? "").split("\n").filter(Boolean).length,
    file: (name) => read(join(available, name)),
    linked: (name) => read(join(enabled, name)),
  };
}

test("nginx sites: both are written, enabled and reloaded", (t) => {
  const r = run(t);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.reloads, 2);
  assert.match(r.linked("default"), /listen 80 default_server;/);
  assert.match(r.linked("cumulus-id-russia"), /proxy_pass http:\/\/127\.0\.0\.1:3000;/);
});

test("nginx sites: the HTTP redirect names this host, not the request's Host header", (t) => {
  const config = run(t).file("default");
  assert.ok(config.includes(`return 301 https://${HOST}$request_uri;`), config);
  assert.doesNotMatch(config, /\$host/);
});

test("nginx sites: a rejected update restores the previous config and fails the run", (t) => {
  for (const name of ["default", "cumulus-id-russia"]) {
    const r = run(t, { reject: name, existing: { [name]: "# previous\n" } });
    assert.equal(r.status, 1, `${name}: ${r.stderr}`);
    assert.match(r.stderr, new RegExp(`FAILED: nginx rejects the new ${name} site`));
    assert.equal(r.file(name), "# previous\n");
    assert.equal(r.linked(name), "# previous\n");
    assert.doesNotMatch(r.stdout, /finished/);
    assert.equal(r.reloads, name === "default" ? 0 : 1, "nothing is reloaded with the rejected config");
  }
});

test("nginx sites: a rejected first install leaves no file or link behind", (t) => {
  const r = run(t, { reject: "cumulus-id-russia" });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.file("cumulus-id-russia"), null);
  assert.equal(r.linked("cumulus-id-russia"), null);
  assert.ok(r.file("default"), "the site accepted before it stays");
});
