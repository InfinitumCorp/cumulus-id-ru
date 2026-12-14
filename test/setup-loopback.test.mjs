// The loopback preload that scripts/setup.sh writes, run for real under Node: the app calls
// listen(port) with no host and must end up on 127.0.0.1 only.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const SETUP = readFileSync(join(REPO, "scripts", "setup.sh"), "utf8");
const PRELOAD = SETUP.match(/^sudo tee \$LOOPBACK >\/dev\/null <<'JS'\n([\s\S]*?)\nJS$/m)?.[1];

// Listens the way `call` says, as an ES module like the app, and returns the bound address.
function boundAddress(call, { preload = true } = {}) {
  assert.ok(PRELOAD, "no preload heredoc in setup.sh");
  const dir = mkdtempSync(join(tmpdir(), "cid-loopback-"));
  try {
    writeFileSync(join(dir, "loopback.cjs"), PRELOAD);
    writeFileSync(join(dir, "app.mjs"), `
      import { createServer } from "node:http";
      const server = createServer();
      server.on("listening", () => { process.stdout.write(server.address().address); server.close(); });
      ${call};
    `);
    const args = preload ? ["--require", join(dir, "loopback.cjs")] : [];
    const r = spawnSync(process.execPath, [...args, join(dir, "app.mjs")], { encoding: "utf8", timeout: 20000 });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("without the preload a host-less listen is open to every interface", () => {
  assert.ok(["::", "0.0.0.0"].includes(boundAddress("server.listen(0, () => {})", { preload: false })));
});

for (const call of [
  "server.listen(0, () => {})", // apps/spectre/src/server/main.ts
  "server.listen(0)",
  "server.listen(0, undefined, () => {})",
  "server.listen({ port: 0 })",
]) {
  test(`preload: ${call} binds to loopback`, () => {
    assert.equal(boundAddress(call), "127.0.0.1");
  });
}

test("preload: a host that is named is left alone", () => {
  assert.equal(boundAddress('server.listen(0, "0.0.0.0")'), "0.0.0.0");
  assert.equal(boundAddress('server.listen({ port: 0, host: "0.0.0.0" })'), "0.0.0.0");
});

test("the service starts the app with the preload", () => {
  assert.match(SETUP, /^LOOPBACK=\/opt\/cumulus-id\/loopback\.cjs$/m);
  assert.match(SETUP, /^ExecStart=.* exec \/usr\/local\/bin\/node --require \$LOOPBACK --require \$GUARD src\/server\/main\.ts'$/m);
  assert.ok(SETUP.indexOf("tee $LOOPBACK") < SETUP.indexOf("systemctl restart cumulus-id"));
});
