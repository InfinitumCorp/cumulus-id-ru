// Runs the post-restart health check taken from scripts/setup.sh with stubbed curl, sudo and
// sleep: a service that does not answer must fail the script.
//
// Run: node --test test/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const SETUP = readFileSync(join(REPO, "scripts", "setup.sh"), "utf8");
const skip = process.platform === "win32" && "needs POSIX command stubs";

// Like real curl, print 000 and exit non-zero when nothing is listening. The URL is the last argument.
const STUBS = {
  curl: `#!/bin/sh
for url; do :; done
case "$url" in */.well-known/openid-configuration) code=$STUB_DISCOVERY ;; *) code=$STUB_ROOT ;; esac
printf '%s' "$code"
[ "$code" != 000 ] || exit 7
`,
  sudo: `#!/bin/sh
case "$1" in journalctl) echo "stub journal line" ;; esac
`,
  sleep: "#!/bin/sh\n",
};

function run(root, discovery) {
  const block = SETUP.match(/^sudo systemctl restart cumulus-id\n[\s\S]*?(?=^# HTTP:)/m)?.[0];
  assert.ok(block, "restart block not found in setup.sh");
  const script = `set -euo pipefail\nPORT=3000\nlog() { echo "[cumulus-id] $*"; }\n${block}echo REACHED-NGINX\n`;
  const dir = mkdtempSync(join(tmpdir(), "cid-health-"));
  try {
    for (const [name, body] of Object.entries(STUBS)) {
      writeFileSync(join(dir, name), body);
      chmodSync(join(dir, name), 0o755);
    }
    const r = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, STUB_ROOT: root, STUB_DISCOVERY: discovery },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("setup.sh carries on when the restarted service answers", { skip }, () => {
  const r = run("200", "200");
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /local \/: 200\n/);
  assert.match(r.out, /local discovery: 200\n/);
  assert.match(r.out, /REACHED-NGINX/);
});

test("setup.sh fails with the journal tail when the service does not answer", { skip }, () => {
  for (const [root, discovery] of [["000", "000"], ["502", "200"], ["200", "404"]]) {
    const r = run(root, discovery);
    assert.equal(r.code, 1, `${root}/${discovery}: ${r.out}${r.err}`);
    assert.match(r.out, new RegExp(`local /: ${root}\\n`));
    assert.match(r.err, /FAILED: cumulus-id does not answer/);
    assert.match(r.err, /stub journal line/);
    assert.ok(!r.out.includes("REACHED-NGINX"));
  }
});
