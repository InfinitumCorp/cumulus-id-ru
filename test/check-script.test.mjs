// Runs scripts/check.sh (the live-site check) against a stubbed curl, so its pass/fail rules are
// tested without the network.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const BASE = "https://ru-id.cumuluscloud.app";
const skip = process.platform === "win32" && "needs a POSIX curl stub";

const HSTS = "Strict-Transport-Security: max-age=31536000";
const GOOD = "Set-Cookie: sid=s3cr3tvalue; HttpOnly; Path=/; SameSite=Lax; Secure";

// The URL is the last argument of every curl call in check.sh.
const STUB = `#!/bin/sh
for url; do :; done
case "$*" in
  *--data-binary*) printf '%s' "$(wc -c)" > "$STUB_SENT"; printf '%s' "$STUB_BIG_BODY" ;;
  *'%{certs}'*) printf '%s' "$STUB_CERTS" ;;
  *'%{redirect_url}'*) printf '%s' "$STUB_REDIRECT" ;;
  *'%{http_code}'*) case "$url" in *:3000/) printf '%s' "$STUB_APP_PORT" ;; http://*) printf 301 ;; *) printf 200 ;; esac ;;
  *'-D -'*) printf '%s' "$STUB_HEADERS"; exit "$STUB_HEADERS_EXIT" ;;
  *) case "$url" in
      */certs) printf '%s' "$STUB_JWKS"; exit "$STUB_JWKS_EXIT" ;;
      *) printf '{"issuer":"${BASE}/realms/cumulus","jwks_uri":"%s","x":1}' "$STUB_JWKS_URI" ;;
    esac ;;
esac
`;

// A throwaway self-signed certificate, in the shape curl's %{certs} prints it.
function certs(days) {
  const r = spawnSync(
    "openssl",
    ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
      "-keyout", "/dev/null", "-days", String(days), "-subj", "/CN=ru-id.cumuluscloud.app"],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  return `Subject:CN = ru-id.cumuluscloud.app\n${r.stdout}`;
}
const FRESH = skip ? "" : certs(60);
const JWKS_URI = `${BASE}/realms/cumulus/protocol/openid-connect/certs`;
const JWKS = '{"keys":[{"kty":"EC","crv":"P-256","kid":"k1"}]}';

function run({ headers = [HSTS, GOOD], redirect = `${BASE}/`, headersExit = 0, served = FRESH, appPort = "000", bigBody = "413", jwksUri = JWKS_URI, jwks = JWKS, jwksExit = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cid-check-"));
  try {
    writeFileSync(join(dir, "curl"), STUB);
    chmodSync(join(dir, "curl"), 0o755);
    const r = spawnSync("bash", [join(REPO, "scripts", "check.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}${delimiter}${process.env.PATH}`,
        BASE,
        STUB_REDIRECT: redirect,
        STUB_CERTS: served,
        STUB_APP_PORT: appPort,
        STUB_BIG_BODY: bigBody,
        STUB_SENT: join(dir, "sent"),
        STUB_JWKS_URI: jwksUri,
        STUB_JWKS: jwks,
        STUB_JWKS_EXIT: String(jwksExit),
        STUB_HEADERS: ["HTTP/2 200", ...headers, "", ""].join("\r\n"),
        STUB_HEADERS_EXIT: String(headersExit),
      },
    });
    const sent = existsSync(join(dir, "sent")) ? Number(readFileSync(join(dir, "sent"), "utf8")) : 0;
    return { code: r.status, out: r.stdout + r.stderr, sent };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("check.sh passes a healthy site and never prints cookie values", { skip }, () => {
  const scoped = "set-cookie: next=abc; HttpOnly; SameSite=Lax; Domain=ru-id.cumuluscloud.app; Secure";
  const r = run({ headers: [HSTS, GOOD, scoped] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /ok {3}cookie sid/);
  assert.match(r.out, /ok {3}cookie next/);
  assert.ok(!r.out.includes("s3cr3tvalue"), r.out);
  const none = run({ headers: [HSTS] });
  assert.equal(none.code, 0, none.out);
});

test("check.sh fails when any cookie is weak or scoped outside this host", { skip }, () => {
  const cases = {
    "no-Secure": "Set-Cookie: a=1; HttpOnly; SameSite=Lax",
    "no-HttpOnly": "Set-Cookie: a=1; Secure; SameSite=Lax",
    "no-SameSite": "Set-Cookie: a=1; Secure; HttpOnly",
    "domain=cumuluscloud.app": `${GOOD}; Domain=cumuluscloud.app`,
    "domain=evil-ru-id.cumuluscloud.app": `${GOOD}; Domain=evil-ru-id.cumuluscloud.app`,
  };
  for (const [reason, cookie] of Object.entries(cases)) {
    // The good cookie comes first: every cookie is checked, not only the first.
    const r = run({ headers: [HSTS, GOOD, cookie] });
    assert.equal(r.code, 1, `${reason}: ${r.out}`);
    assert.ok(r.out.includes(reason), `${reason}: ${r.out}`);
  }
  // A cookie value that looks like an attribute does not count as one.
  const r = run({ headers: [HSTS, "Set-Cookie: secure=1; HttpOnly; SameSite=Lax"] });
  assert.equal(r.code, 1, r.out);
});

test("check.sh fails on missing or short HSTS, a wrong redirect, or no response", { skip }, () => {
  for (const headers of [[GOOD], ["Strict-Transport-Security: max-age=300", GOOD]]) {
    const r = run({ headers });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /FAIL HSTS/);
  }
  const redirect = run({ redirect: "http://elsewhere.example/" });
  assert.equal(redirect.code, 1, redirect.out);
  assert.match(redirect.out, /FAIL redirect target/);
  const dead = run({ headers: [], headersExit: 28 });
  assert.equal(dead.code, 1, dead.out);
  assert.match(dead.out, /FAIL response headers/);
});

test("check.sh fails when the served certificate is close to expiry or cannot be read", { skip }, () => {
  const fresh = run();
  assert.match(fresh.out, /ok {3}certificate valid until /);
  const soon = run({ served: certs(13) });
  assert.equal(soon.code, 1, soon.out);
  assert.match(soon.out, /FAIL certificate: expires .*less than 14 days left/);
  // Only the first certificate is the site's: a long-lived issuer after it must not hide it.
  const chain = run({ served: certs(3) + FRESH });
  assert.equal(chain.code, 1, chain.out);
  const none = run({ served: "" });
  assert.equal(none.code, 1, none.out);
  assert.match(none.out, /FAIL certificate: none read/);
});

test("check.sh fails when the app's own port answers from outside", { skip }, () => {
  const r = run({ appPort: "200" });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /^FAIL app port 3000 answers \(200\)/m);
  assert.match(run().out, /^ok   app port 3000 does not answer$/m);
});

test("check.sh fails when a body over 2 MiB is not refused with 413", { skip }, () => {
  const good = run();
  assert.match(good.out, /^ok   body over 2 MiB refused \(413\)$/m);
  assert.equal(good.sent, 2 * 1024 * 1024 + 1);
  for (const bigBody of ["200", "404", "000"]) {
    const r = run({ bigBody });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, new RegExp(`^FAIL body over 2 MiB: got ${bigBody}, want 413`, "m"));
  }
});

test("check.sh fails when the signing keys are missing, empty or named off this site", { skip }, () => {
  assert.match(run().out, /^ok   signing keys served$/m);
  for (const opts of [{ jwks: '{"keys":[]}' }, { jwks: "<html>502</html>" }, { jwks: "", jwksExit: 22 }]) {
    const r = run(opts);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /^FAIL signing keys: no key read from /m);
  }
  for (const jwksUri of ["", "https://elsewhere.example/certs", `${BASE}.evil.example/certs`]) {
    const r = run({ jwksUri });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /^FAIL signing keys: jwks_uri /m);
  }
});
