// scripts/restore.sh against a real, throwaway PostgreSQL (socket only, in a temp dir) and the real
// sealer. sudo, systemctl and curl are stubbed; sudo -u NAME connects as that database role.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const script = readFileSync(fileURLToPath(new URL("../scripts/restore.sh", import.meta.url)), "utf8");
const sealer = fileURLToPath(new URL("../scripts/inf512-backup.mjs", import.meta.url));

const pgRoot = "/usr/lib/postgresql";
const pgBin = existsSync(pgRoot)
  ? readdirSync(pgRoot).sort((a, b) => b - a).map((v) => join(pgRoot, v, "bin")).find((d) => existsSync(join(d, "initdb")))
  : undefined;
const skip = !pgBin ? "PostgreSQL server binaries not installed"
  : process.getuid?.() === 0 ? "initdb does not run as root" : false;

describe("restore.sh", { skip }, () => {
  let dir, env, backup;

  const stub = (name, body) => {
    writeFileSync(join(dir, "bin", name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(dir, "bin", name), 0o755);
  };
  const sql = (db, text, user = "postgres") =>
    execFileSync("psql", ["-qtAX", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", text], { env: { ...env, PGUSER: user }, encoding: "utf8" }).trim();
  const databases = () => sql("postgres", "SELECT datname FROM pg_database WHERE datname LIKE 'cumulus%' ORDER BY 1").split("\n");
  const rows = (db = "cumulus_id") => sql(db, "SELECT string_agg(id::text, ',' ORDER BY id) FROM cid_accounts");
  const calls = () => (existsSync(join(dir, "systemctl.log")) ? readFileSync(join(dir, "systemctl.log"), "utf8").trim().split("\n") : []);
  // Fed on stdin, as `ssh host 'sudo bash -s -- ...' < scripts/restore.sh` does.
  const restore = (args, extra = {}) =>
    spawnSync("bash", ["-s", "--", ...args], { input: script, env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 });

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "cid-restore-"));
    execFileSync("mkdir", [join(dir, "bin"), join(dir, "backups")]);
    chmodSync(join(dir, "backups"), 0o700);
    writeFileSync(join(dir, "key"), randomBytes(64).toString("hex"), { mode: 0o600 });
    env = {
      PATH: `${join(dir, "bin")}:${pgBin}:${process.env.PATH}`,
      PGHOST: dir, PGUSER: "postgres",
      MASTER_KEY: join(dir, "key"), SEALER: sealer, NODE: process.execPath, HEALTH_TRIES: "1",
    };
    stub("sudo", 'if [ "$1" = -u ]; then export PGUSER=$2; shift 2; fi\nexec "$@"');
    stub("systemctl", `echo "$*" >> ${join(dir, "systemctl.log")}`);
    stub("curl", 'printf "${STUB_CODE:-200}"');
    stub("dump", `exec ${join(pgBin, "pg_dump")} -Fc cumulus_id`);
    execFileSync(join(pgBin, "initdb"), ["-D", join(dir, "data"), "-U", "postgres", "-A", "trust"], { stdio: "ignore" });
    execFileSync(join(pgBin, "pg_ctl"), ["-D", join(dir, "data"), "-o", `-c listen_addresses='' -k ${dir}`, "-l", join(dir, "pg.log"), "-w", "start"], { stdio: "ignore" });
    sql("postgres", "CREATE ROLE cumulusid LOGIN");

    sql("postgres", "CREATE DATABASE cumulus_id OWNER cumulusid");
    sql("cumulus_id", "CREATE TABLE cid_accounts (id int PRIMARY KEY); INSERT INTO cid_accounts VALUES (1), (2)", "cumulusid");
    execFileSync(process.execPath, [sealer, "backup"], {
      env: { ...env, PGUSER: "cumulusid", CID_PG_DUMP: join(dir, "bin", "dump"), CID_BACKUP_DIR: join(dir, "backups"), INF512_MASTER_KEY: readFileSync(join(dir, "key"), "utf8") },
      stdio: "ignore",
    });
    backup = join(dir, "backups", readdirSync(join(dir, "backups"))[0]);
  });

  after(() => {
    if (!dir) return;
    spawnSync(join(pgBin, "pg_ctl"), ["-D", join(dir, "data"), "-w", "-m", "immediate", "stop"], { stdio: "ignore" });
    rmSync(dir, { recursive: true, force: true });
  });

  // The live database is ahead of the backup: a later release added a table that references accounts.
  beforeEach(() => {
    for (const db of databases()) sql("postgres", `DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
    sql("postgres", "CREATE DATABASE cumulus_id OWNER cumulusid");
    sql("cumulus_id", "CREATE TABLE cid_accounts (id int PRIMARY KEY); INSERT INTO cid_accounts VALUES (1), (2), (3);" +
      "CREATE TABLE cid_newer (account int REFERENCES cid_accounts); INSERT INTO cid_newer VALUES (3)", "cumulusid");
    rmSync(join(dir, "systemctl.log"), { force: true });
  });

  const untouched = () => {
    assert.equal(rows(), "1,2,3");
    assert.deepEqual(databases(), ["cumulus_id"]);
  };

  it("swaps in the backup over a newer schema and keeps the replaced database", () => {
    const r = restore([backup]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(rows(), "1,2");
    assert.equal(sql("cumulus_id", "SELECT to_regclass('cid_newer') IS NULL"), "t");
    assert.equal(sql("cumulus_id", "SELECT tableowner FROM pg_tables WHERE tablename = 'cid_accounts'"), "cumulusid");
    const [live, kept, ...rest] = databases();
    assert.deepEqual([live, rest], ["cumulus_id", []]);
    assert.match(kept, /^cumulus_id_before_restore_\d{14}$/);
    assert.equal(rows(kept), "1,2,3");
    assert.deepEqual(calls(), ["stop cumulus-id", "start cumulus-id"]);
  });

  it("--check restores to a scratch database and changes nothing", () => {
    const r = restore(["--check", backup]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /restores: 2 accounts/);
    untouched();
    assert.deepEqual(calls(), []);
  });

  it("leaves the live database and service alone when the backup cannot be opened", () => {
    const damaged = join(dir, "damaged", backup.split("/").pop());
    execFileSync("mkdir", ["-p", join(dir, "damaged")]);
    const bytes = readFileSync(backup);
    bytes[bytes.length >> 1] ^= 1;
    writeFileSync(damaged, bytes);
    const r = restore([damaged]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /did not restore/);
    untouched();
    assert.deepEqual(calls(), []);
  });

  it("restarts the service on the old database when the swap is refused", async () => {
    const other = spawn("psql", ["-d", "cumulus_id", "-c", "SELECT pg_sleep(30)"], { env, stdio: "ignore" });
    try {
      while (sql("postgres", "SELECT count(*) FROM pg_stat_activity WHERE datname = 'cumulus_id'") === "0");
      const r = restore([backup]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /could not swap/);
      untouched();
      assert.deepEqual(calls(), ["stop cumulus-id", "start cumulus-id"]);
    } finally {
      other.kill();
    }
  });

  it("fails and says how to go back when the service does not answer", () => {
    const r = restore([backup], { STUB_CODE: "502" });
    assert.equal(r.status, 1);
    const back = r.stderr.match(/-c '(ALTER DATABASE [^']+)'/);
    assert.ok(back, r.stderr);
    sql("postgres", back[1]);
    assert.equal(rows(), "1,2,3");
  });

  it("refuses a relative path or a missing file before creating anything", () => {
    assert.equal(restore(["backups/x.dump.inf5"]).status, 2);
    assert.equal(restore([join(dir, "backups", "none.dump.inf5")]).status, 1);
    untouched();
  });
});
