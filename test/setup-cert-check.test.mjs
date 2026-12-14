// The daily certificate check that scripts/setup.sh installs: run the unit's own ExecStart command
// against a local TLS server (port and trust store swapped in), and check how it is scheduled.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SETUP = readFileSync(new URL("../scripts/setup.sh", import.meta.url), "utf8");
const HOST = "ru-id.cumuluscloud.app";
const COMMAND = SETUP.match(/^ExecStart=\/bin\/bash -c '(set -o pipefail; openssl s_client [^'\n]*)'$/m)?.[1];

function certificate(dir, name, days, host) {
  const key = join(dir, `${name}.key`);
  const cert = join(dir, `${name}.pem`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", String(days), "-subj", `/CN=${host}`, "-addext", `subjectAltName=DNS:${host}`], { stdio: "ignore" });
  return { key: readFileSync(key), cert: readFileSync(cert), path: cert };
}

/** Exit code of the unit's command against 127.0.0.1:port, trusting only `ca`. */
function check(port, ca) {
  const command = COMMAND.replaceAll("$HOST", HOST).replace("127.0.0.1:443", `127.0.0.1:${port}`);
  return new Promise((done) => {
    execFile("/bin/bash", ["-c", command], { env: { PATH: process.env.PATH, SSL_CERT_FILE: ca }, timeout: 30_000 },
      (error) => done(error ? error.code : 0));
  });
}

async function serve(t, { key, cert }) {
  const server = createServer({ key, cert }, (socket) => socket.end());
  server.on("tlsClientError", () => {});
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => server.close());
  return server.address().port;
}

test("certificate check: passes only for a trusted, matching certificate with 14 days left", async (t) => {
  assert.ok(COMMAND, "no certificate check command in setup.sh");
  const dir = mkdtempSync(join(tmpdir(), "cert-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const good = certificate(dir, "good", 90, HOST);
  const expiring = certificate(dir, "expiring", 5, HOST);
  const otherHost = certificate(dir, "other", 90, "id.example.test");

  const goodPort = await serve(t, good);
  assert.equal(await check(goodPort, good.path), 0, "a healthy certificate must pass");
  assert.notEqual(await check(goodPort, otherHost.path), 0, "an untrusted certificate must fail");
  assert.notEqual(await check(await serve(t, expiring), expiring.path), 0, "5 days left must fail");
  assert.notEqual(await check(await serve(t, otherHost), otherHost.path), 0, "another host's name must fail");

  const closed = createServer();
  await new Promise((ready) => closed.listen(0, "127.0.0.1", ready));
  const { port } = closed.address();
  await new Promise((done) => closed.close(done));
  assert.notEqual(await check(port, good.path), 0, "nothing listening must fail");
});

test("certificate check: unprivileged, local only, daily, enabled after HTTPS is set up", () => {
  const unit = SETUP.split("/etc/systemd/system/cumulus-id-cert-check.service >/dev/null <<EOF\n")[1].split("\nEOF\n")[0];
  assert.match(unit, /^DynamicUser=true$/m);
  assert.match(unit, /^IPAddressDeny=any$/m);
  assert.match(unit, /^IPAddressAllow=localhost$/m);
  assert.doesNotMatch(unit, /^(User|ReadWritePaths)=|^ExecStart\w*=\+|letsencrypt/m);
  assert.match(SETUP, /cumulus-id-cert-check\.timer >\/dev\/null <<'UNIT'[\s\S]*?OnCalendar=\*-\*-\* 05:30:00 UTC\nPersistent=true/);
  assert.ok(SETUP.indexOf("enable --now cumulus-id-cert-check.timer") > SETUP.indexOf("certbot certonly"));
});
