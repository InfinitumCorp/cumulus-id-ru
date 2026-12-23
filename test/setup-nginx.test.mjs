// The nginx part of scripts/setup.sh: run install_site and the site configs it writes, with nginx,
// systemctl and sudo stubbed and /etc/nginx moved into a temp dir. The last test serves the HTTPS
// site with a real nginx when one is present (NGINX_BIN, else /usr/sbin/nginx), and is skipped if not.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { request } from "node:https";
import { connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SETUP = readFileSync(new URL("../scripts/setup.sh", import.meta.url), "utf8");
const HOST = "ru-id.cumuluscloud.app";
const NGINX = process.env.NGINX_BIN || "/usr/sbin/nginx";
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

const listening = (server) => new Promise((ready) => server.listen(0, "127.0.0.1", () => ready(server.address().port)));

/** Status of GET / over TLS, or "refused" when no response comes back. `sni: ""` sends no name. */
function get(port, { sni, host, ca }) {
  return new Promise((done) => {
    const req = request({ host: "127.0.0.1", port, path: "/", servername: sni, headers: { host }, agent: false,
      ca, rejectUnauthorized: Boolean(ca), timeout: 10_000 }, (res) => { res.resume(); done(res.statusCode); });
    req.on("timeout", () => req.destroy());
    req.on("error", () => done("refused"));
    req.end();
  });
}

/** Serves the HTTPS site setup.sh writes with a real nginx, in front of a stub app. */
async function serve(t) {
  const dir = mkdtempSync(join(tmpdir(), "setup-nginx-real-"));
  let nginx;
  t.after(async () => {
    if (nginx && nginx.exitCode === null) {
      const exited = new Promise((done) => nginx.once("exit", done));
      nginx.kill("SIGTERM");
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "30", "-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`], { stdio: "ignore" });

  const seen = [];
  const app = createServer((req, res) => { seen.push(req.headers.host); req.resume().on("end", () => res.end("ok")); });
  const appPort = await listening(app);
  t.after(() => app.close());
  const probe = createTcpServer();
  const port = await listening(probe);
  await new Promise((done) => probe.close(done));

  const written = run(t).file("cumulus-id-russia");
  // The limits that ship. The served copy refills at 10r/m (one token every 6s) so request timing
  // during the ~250ms burst cannot refill a token, while staying fast enough that nginx's
  // ngx_http_limit_req_account() (which starts the non-last zone cid_auth with lr->last = 0) drains
  // its initial 1000ms excess on runners booted < 62.5s ago (rate=1r/m needs >= 62.5s uptime).
  assert.match(written, /zone=cid_auth:10m rate=1r\/s;/);
  assert.match(written, /zone=cid_mfa:10m rate=10r\/m;/);
  const config = written
    .replace(/(zone=cid_(?:auth|mfa):10m rate=)\d+r\/[sm];/g, (_, prefix) => prefix + "10r/m;")
    .replace(/^\s*listen \[::\]:443.*$/gm, "")
    .replaceAll("listen 443 ", `listen 127.0.0.1:${port} `)
    .replace(`/etc/letsencrypt/live/${HOST}/fullchain.pem`, cert)
    .replace(`/etc/letsencrypt/live/${HOST}/privkey.pem`, key)
    .replace("127.0.0.1:3000", `127.0.0.1:${appPort}`)
    .replaceAll("/var/log/nginx/access.log", join(dir, "access.log"));
  const temp = ["client_body", "proxy", "fastcgi", "uwsgi", "scgi"]
    .map((name) => `${name}_temp_path ${join(dir, name)};`).join("\n");
  const main = join(dir, "nginx.conf");
  // ssl_protocols as in Ubuntu's nginx.conf, which the site configs have to override.
  writeFileSync(main, `daemon off;\npid ${join(dir, "nginx.pid")};\nevents {}\nhttp {\naccess_log off;\n${temp}\n` +
    `ssl_protocols TLSv1 TLSv1.1 TLSv1.2 TLSv1.3;\n${config}\n}\n`);
  nginx = spawn(NGINX, ["-p", dir, "-c", main, "-e", "stderr"], { stdio: ["ignore", "ignore", "pipe"] });
  let errors = "";
  nginx.stderr.on("data", (chunk) => { errors += chunk; });
  const open = () => new Promise((done) => {
    const socket = connect(port, "127.0.0.1", () => { socket.end(); done(true); });
    socket.on("error", () => done(false));
  });
  for (let i = 0; i < 100 && nginx.exitCode === null && !(await open()); i++) {
    await new Promise((done) => setTimeout(done, 50));
  }
  const accessLog = join(dir, "access.log");
  const logged = () => (existsSync(accessLog) ? readFileSync(accessLog, "utf8").split("\n").filter(Boolean) : []);
  return { port, ca: readFileSync(cert), seen, logged, errors: () => errors };
}

const REAL = { skip: existsSync(NGINX) ? false : `no nginx at ${NGINX}` };

test("nginx sites: over HTTPS only this host's name reaches the app (real nginx)", REAL, async (t) => {
    const { port, ca, seen, errors } = await serve(t);
        assert.equal(await get(port, { sni: HOST, host: HOST, ca }), 200, errors());
    assert.deepEqual(seen, [HOST]);
    for (const sni of ["evil.example.test", ""]) {
      assert.equal(await get(port, { sni, host: HOST }), "refused", `SNI "${sni}" must not complete a handshake`);
    }
    assert.equal(await get(port, { sni: HOST, host: "evil.example.test", ca }), "refused");
    assert.deepEqual(seen, [HOST], "no refused request reached the app");
  });

/** One request with the path sent exactly as written. */
function send(port, ca, method, path, headers = {}) {
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port, method, path, servername: HOST, headers: { host: HOST, ...headers },
      agent: false, ca, timeout: 10_000 }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", fail);
    req.end();
  });
}

async function statuses(port, ca, count, method, path) {
  const got = [];
  for (let i = 0; i < count; i++) got.push((await send(port, ca, method, path)).status);
  return got;
}

test("nginx sites: sign-up and sign-in POSTs are rate limited, other requests are not (real nginx)", REAL, async (t) => {
  const { port, ca, seen, errors } = await serve(t);
  const got = await statuses(port, ca, 45, "POST", "/api/auth/signin");
  assert.deepEqual(got.slice(0, 31), Array(31).fill(200), `the burst goes through ${errors()}`);
  assert.deepEqual(got.slice(31), Array(14).fill(429), got.join(","));
  const reached = seen.length;

  // Spellings the app routes to sign-in or sign-up, whatever nginx makes of them.
  for (const path of ["/api/auth/signup", "/api/auth/signin/finish", "/api/auth/signin?x=1", "/api\\auth\\signin",
    "/zz%2Fyy/../api/auth/signin", "//x/api/auth/signin"]) {
    assert.deepEqual(await statuses(port, ca, 2, "POST", path), [429, 429], path);
  }
  assert.equal(seen.length, reached, "refused requests do not reach the app");

  const blocked = await send(port, ca, "POST", "/api/auth/signin");
  assert.equal(blocked.status, 429);
  assert.match(blocked.headers["content-type"], /^application\/json/);
  assert.equal(JSON.parse(blocked.body).code, "rate_limited");
  assert.equal(blocked.headers["strict-transport-security"], "max-age=31536000");

  for (const [method, path] of [["GET", "/api/auth/signin"], ["GET", "/"], ["POST", "/realms/cumulus/protocol/openid-connect/token"],
    ["POST", "/api/auth/signout"], ["POST", "/api/search?q=signin"]]) {
    assert.deepEqual(await statuses(port, ca, 3, method, path), [200, 200, 200], `${method} ${path}`);
  }
});

test("nginx sites: MFA codes get a tighter limit (real nginx)", REAL, async (t) => {
  const { port, ca, errors } = await serve(t);
  const got = await statuses(port, ca, 20, "POST", "/api/auth/mfa");
  assert.deepEqual(got.slice(0, 11), Array(11).fill(200), errors());
  assert.deepEqual(got.slice(11), Array(9).fill(429), got.join(","));
  assert.equal((await send(port, ca, "POST", "/api/auth/signin")).status, 200, "sign-in has its own limit");
});

test("nginx sites: no query string is logged, on either port", (t) => {
  const r = run(t);
  assert.match(r.file("default"), /^\s*access_log off;$/m);
  const https = r.file("cumulus-id-russia");
  const servers = https.match(/^server \{$/gm).length;
  assert.equal(https.match(/^\s*access_log \/var\/log\/nginx\/access\.log cid_paths;$/gm)?.length, servers, https);
  assert.doesNotMatch(https.match(/^log_format [^;]*;/m)[0], /\$(request|request_uri|args|query_string|http_referer)\b|\$arg_/);
});

test("nginx sites: the access log keeps paths, not query strings (real nginx)", REAL, async (t) => {
  const { port, ca, logged, errors } = await serve(t);
  const logout = "/realms/cumulus/protocol/openid-connect/logout";
  await send(port, ca, "GET", `${logout}?id_token_hint=aaa.SECRET.ccc&state=SECRET`, {
    referer: "https://app.example.test/return?code=SECRET#SECRET", "user-agent": "probe/1" });
  await send(port, ca, "GET", "/");
  for (let i = 0; i < 100 && logged().length < 2; i++) await new Promise((done) => setTimeout(done, 50));
  const lines = logged();
  assert.equal(lines.length, 2, errors());
  assert.doesNotMatch(lines.join("\n"), /SECRET|\?/);
  assert.ok(lines[0].startsWith("127.0.0.1 - - ["), lines[0]);
  assert.ok(lines[0].endsWith(`"GET ${logout} HTTP/1.1" 200 2 "https://app.example.test/return" "probe/1"`), lines[0]);
  assert.ok(lines[1].endsWith('"GET / HTTP/1.1" 200 2 "-" "-"'), lines[1]);
});

/** Status of a sign-out POST declaring `length` bytes; the body is sent only when `send` is set. */
function upload(port, ca, length, { send: sendBody }) {
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port, method: "POST", path: "/api/auth/signout", servername: HOST,
      headers: { host: HOST, "content-length": length }, agent: false, ca, timeout: 10_000 }, (res) => {
      res.resume();
      done(res.statusCode);
      if (!sendBody) req.destroy();
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", fail);
    if (sendBody) req.end(Buffer.alloc(length));
    else req.flushHeaders();
  });
}

test("nginx sites: a body over 2 MiB is refused before it is taken in (real nginx)", REAL, async (t) => {
  const { port, ca, seen, errors } = await serve(t);
  const limit = 2 * 1024 * 1024; // the largest body any handler in the pinned app reads
  assert.equal(await upload(port, ca, limit, { send: true }), 200, errors());
  assert.equal(seen.length, 1);
  assert.equal(await upload(port, ca, limit + 1, { send: false }), 413, errors());
  assert.equal(seen.length, 1, "the refused request does not reach the app");
});

test("nginx sites: check.sh's oversized-body probe gets 413 from this config (real nginx)", REAL, async (t) => {
  const { port, ca, seen, errors } = await serve(t);
  const script = readFileSync(new URL("../scripts/check.sh", import.meta.url), "utf8");
  const probe = /^got=\$\(head -c .*\n.*--data-binary.*\)$/m.exec(script)?.[0];
  assert.ok(probe, "the body probe was not found in check.sh");
  const home = mkdtempSync(join(tmpdir(), "setup-nginx-curl-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, "ca.pem"), ca);
  writeFileSync(join(home, ".curlrc"), `cacert = "${join(home, "ca.pem")}"\nconnect-to = "${HOST}:443:127.0.0.1:${port}"\nnoproxy = "*"\n`);
  // Not spawnSync: the stub app runs in this process and has to be able to answer.
  const curl = spawn("bash", ["-c", `${probe}\nprintf %s "$got"`], {
    env: { ...process.env, CURL_HOME: home, HOME: home, BASE: `https://${HOST}` },
  });
  let out = "";
  curl.stdout.on("data", (chunk) => { out += chunk; });
  await new Promise((done) => curl.on("close", done));
  assert.equal(out, "413", errors());
  assert.deepEqual(seen, [], "the upload does not reach the app");
});
