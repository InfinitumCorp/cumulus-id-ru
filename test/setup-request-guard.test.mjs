// The request guard preload that scripts/setup.sh writes, run for real under Node against a server
// that handles requests the way the pinned app does: `void handle(req, res)`, URL parsed outside try.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const SETUP = readFileSync(join(REPO, "scripts", "setup.sh"), "utf8");
const PRELOAD = SETUP.match(/^sudo tee \$GUARD >\/dev\/null <<'JS'\n([\s\S]*?)\nJS$/m)?.[1];

const APP = `
  import { createServer } from "node:http";
  async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://localhost");
    res.end("app " + url.pathname);
  }
  const server = createServer((req, res) => void handle(req, res));
  server.listen(0, "127.0.0.1", () => process.stdout.write(String(server.address().port)));
`;

async function withApp({ preload }, body) {
  assert.ok(PRELOAD, "no guard heredoc in setup.sh");
  const dir = mkdtempSync(join(tmpdir(), "cid-guard-"));
  writeFileSync(join(dir, "guard.cjs"), PRELOAD);
  writeFileSync(join(dir, "app.mjs"), APP);
  const args = preload ? ["--require", join(dir, "guard.cjs")] : [];
  const app = spawn(process.execPath, [...args, join(dir, "app.mjs")], { stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(app, "exit");
  try {
    const [port] = await once(app.stdout, "data");
    await body(Number(port), exited);
  } finally {
    app.kill();
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
}

// Sends the target exactly as written (an HTTP client would tidy it) and returns the whole answer.
function get(port, target) {
  return new Promise((resolve) => {
    let out = "";
    const socket = connect(port, "127.0.0.1", () =>
      socket.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    socket.setEncoding("utf8");
    socket.on("data", (d) => (out += d));
    socket.on("error", () => {});
    socket.on("close", () => resolve(out));
  });
}

const BAD = ["//", "///", "//[", "//x:99999", "http://["];

test("without the guard, GET // stops the process", { timeout: 20000 }, async () => {
  await withApp({ preload: false }, async (port, exited) => {
    await get(port, "//");
    const [code] = await exited;
    assert.notEqual(code, 0);
  });
});

test("guard: a target the app cannot parse gets 400 and the app keeps serving", { timeout: 20000 }, async () => {
  await withApp({ preload: true }, async (port) => {
    for (const target of BAD) {
      assert.match(await get(port, target), /^HTTP\/1\.1 400 [\s\S]*"Bad request"/, target);
    }
    // Backslashes never get that far: Node's own HTTP parser refuses them.
    assert.match(await get(port, "\\\\\\\\"), /^HTTP\/1\.1 400 /);
    assert.match(await get(port, "/api/auth/signin?a=//"), /^HTTP\/1\.1 200 [\s\S]*app \/api\/auth\/signin/);
  });
});

test("the service starts the app with the guard", () => {
  assert.match(SETUP, /^GUARD=\/opt\/cumulus-id\/request-guard\.cjs$/m);
  assert.match(SETUP, /^ExecStart=.* --require \$GUARD src\/server\/main\.ts'$/m);
  assert.ok(SETUP.indexOf("tee $GUARD") < SETUP.indexOf("systemctl restart cumulus-id"));
});
