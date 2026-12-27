// inf512-v1 tests for cumulus-id-ru.
//
// Layers:
//   1. Known-answer vectors from the FROZEN third_party/inf512-v1/vectors/inf512-v1.json
//      (the contract shared by every Infinitum platform).
//   2. The repo's real call path: scripts/inf512-backup.mjs seal/open/migrate/prune
//      running against a temp backup dir with a fake dump stream.
//   3. Failure behaviour: tamper, wrong key, wrong info, bad/missing master key,
//      legacy-plaintext migration idempotence.
//
// Run: node --test test/

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, statSync, symlinkSync, utimesSync } from "node:fs";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const V = JSON.parse(readFileSync(join(REPO, "third_party", "inf512-v1", "vectors", "inf512-v1.json"), "utf8"));

import * as N from "../third_party/inf512-v1/dist/src/node.js";
import * as W from "../third_party/inf512-v1/dist/src/web.js";
import * as F from "../third_party/inf512-v1/dist/src/format.js";
import {
  Inf512DirError,
  Inf512KeyError,
  flushPath,
  checkBackupDir, checkFreshness, Inf512StaleError,
  envelopeId,
  isSealed,
  loadMaster,
  migrateLegacy,
  legacyTargetId,
  openDump,
  prune,
  sealDump,
  stem,
  verifyEnvelope,
  writeSealedVerified,
  Inf512SelfCheckError,
} from "../scripts/inf512-backup.mjs";

const hex = (s) => new Uint8Array(Buffer.from(s, "hex"));
const show = (b) => Buffer.from(b).toString("hex");
const utf8 = (s) => new TextEncoder().encode(s);
const unutf8 = (b) => new TextDecoder().decode(b);
const master = N.randomMaster();
const info = F.infoString("t", "p", "1");
const pt = utf8("hello world, this is plaintext");

// ---------- 1. frozen known-answer vectors ----------

test("KAT: sha512 / hmacSha512 / hkdfSha512 from inf512-v1.json", () => {
  for (const v of V.sha512) assert.equal(show(N.sha512(hex(v.input))), v.digest);
  for (const v of V.hmacSha512) assert.equal(show(N.hmacSha512(hex(v.key), hex(v.data))), v.mac);
  for (const v of V.hkdfSha512) assert.equal(show(N.hkdfSha512(hex(v.master), hex(v.salt), v.info, v.length)), v.okm);
});

test("KAT: HKDF independent recomputation (RFC 5869 construction)", () => {
  const v = V.hkdfSha512[1];
  const prk = N.hmacSha512(hex(v.salt), hex(v.master));
  let t = new Uint8Array(0);
  const out = [];
  for (let i = 1; out.length < v.length; i++) {
    t = N.hmacSha512(prk, Uint8Array.from([...t, ...Buffer.from(v.info), i]));
    out.push(...t);
  }
  assert.equal(show(Uint8Array.from(out.slice(0, v.length))), v.okm);
});

test("KAT: GCM envelopes reproduce byte-for-byte (Node and WebCrypto parity)", async () => {
  for (const v of V.gcm) {
    const o = { salt: hex(v.salt), nonce: hex(v.nonce) };
    const nodeEnv = N.sealGcm(hex(v.master), v.info, hex(v.plaintext), o);
    const webEnv = await W.sealGcm(hex(v.master), v.info, hex(v.plaintext), o);
    assert.equal(show(nodeEnv), v.envelope);
    assert.equal(show(webEnv), v.envelope); // cross-implementation parity
    assert.equal(show(N.openGcm(hex(v.master), v.info, hex(v.envelope))), v.plaintext);
    assert.equal(unutf8(await W.openGcm(hex(v.master), v.info, hex(v.envelope))),
      unutf8(hex(v.plaintext)));
  }
});

test("KAT: XTS raw block + XTS+HMAC envelopes from inf512-v1.json", () => {
  const r = V.xtsRaw[0];
  assert.equal(show(N.xtsRaw(hex(r.key), hex(r.tweak), hex(r.plaintext), true)), r.ciphertext);
  assert.equal(show(N.xtsRaw(hex(r.key), hex(r.tweak), hex(r.ciphertext), false)), r.plaintext);
  for (const v of V.xtsEnvelope) {
    assert.equal(
      show(sealDump(hex(v.master), hex(v.plaintext), "cumulus_id-" + "x".repeat(4))
        && N.sealXts(hex(v.master), v.info, hex(v.plaintext), hex(v.tweak), { salt: hex(v.salt) })),
      v.envelope,
    );
    assert.equal(show(N.openXts(hex(v.master), v.info, hex(v.envelope))), v.plaintext);
  }
});

test("KAT: IEEE 1619 XTS-AES-256 vector 10 first block", () => {
  const k = hex("2718281828459045235360287471352662497757247093699959574966967627" +
    "3141592653589793238462643383279502884197169399375105820974944592");
  const p = Uint8Array.from({ length: 512 }, (_, i) => i & 255);
  const c = N.xtsRaw(k, hex("ff000000000000000000000000000000"), p, true);
  assert.equal(show(c.subarray(0, 16)), "1c3b3a102f770386e4836c99e370cf9b");
});

test("KAT: argon2id vector", () => {
  const a = V.argon2idMaster[0];
  const m = N.argon2idMaster(hex(a.password), hex(a.salt), a.info,
    { memory: a.memoryKiB, passes: a.passes, parallelism: a.parallelism });
  assert.equal(show(m), a.master);
});

test("negative vector: equal XTS halves rejected; short master rejected", () => {
  if (V.negative?.xtsEqualHalvesKey) {
    assert.throws(() => N.xtsRaw(hex(V.negative.xtsEqualHalvesKey), hex("00".repeat(16)),
      Uint8Array.from({ length: 32 }, () => 7), true), /halves are equal/);
  }
  assert.throws(() => N.sealGcm(new Uint8Array(32), info, pt), /64 bytes/);
});

// ---------- 2. the repo's real call path (seal/open through inf512-backup.mjs) ----------

function freshDir() {
  return mkdtempSync(join(tmpdir(), "inf512-test-"));
}

test("round-trip through the repo call path: sealDump -> file -> openDump", () => {
  const dir = freshDir();
  try {
    const name = "cumulus_id-20261206";
    const dump = Buffer.concat([
      Buffer.from("PGDMP\u0000fake-pg_dump-archive-header"),
      Uint8Array.from({ length: 4096 }, (_, i) => i & 255),
      Buffer.from("trailer-with-\u0000bytes"),
    ]);
    const env = sealDump(master, new Uint8Array(dump), name);
    const file = join(dir, `${name}.dump.inf5`);
    writeFileSync(file, env);

    assert.equal(isSealed(env), true, "sealed output carries an INF5 header");
    // envelope id derives from the filename exactly as cmdOpen does
    assert.equal(envelopeId(`${name}.dump.inf5`), name);
    const back = openDump(master, new Uint8Array(readFileSync(file)), envelopeId(file.split(/[\\/]/).pop()));
    assert.deepEqual(back, new Uint8Array(dump));

    // a plaintext pgdmp would not pass parseHeader — isSealed is what gates migration
    assert.equal(isSealed(new Uint8Array(dump)), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("randomized round-trips across sizes >= 16 bytes (the real backup path)", () => {
  for (const size of [16, 17, 31, 32, 100, 4097, 65536]) {
    const data = Uint8Array.from({ length: size }, () => (Math.random() * 256) | 0);
    const env = sealDump(master, data, stem());
    assert.deepEqual(openDump(master, env, stem()), data);
  }
});

test("info string binds product/purpose/backup-id: different id fails to open", () => {
  const env = sealDump(master, pt, "cumulus_id-20261206");
  assert.throws(() => openDump(master, env, "cumulus_id-20261207"), /authentication failed/);
  // and a wrongly-named file cannot be opened under another name
  const other = F.infoString("cumulus-id-ru", "db-backup", "other-name");
  assert.throws(() => N.openXts(master, other, env), /authentication failed|not an XTS/);
});

// ---------- 3. failure behaviour ----------

test("tamper: flipping one byte in a sealed dump must fail to open", () => {
  const env = sealDump(master, pt, stem());
  for (const i of [0, 5, 8, 40, 100, Math.floor(env.length / 2), env.length - 1]) {
    const t = env.slice();
    t[i] ^= 1;
    assert.throws(() => openDump(master, t, stem()), F.Inf5Error, `flip at ${i} undetected`);
  }
});

test("wrong key and wrong info fail", () => {
  const env = sealDump(master, pt, stem());
  assert.throws(() => openDump(N.randomMaster(), env, stem()), F.Inf5Error);
  assert.throws(() => openDump(master, env, stem() + "-x"), F.Inf5Error);
});

test("missing/garbage INF512_MASTER_KEY fails loudly (no silent plaintext fallback)", () => {
  assert.throws(() => loadMaster({}), Inf512KeyError);
  assert.throws(() => loadMaster({ INF512_MASTER_KEY: "" }), Inf512KeyError);
  assert.throws(() => loadMaster({ INF512_MASTER_KEY: "   " }), Inf512KeyError);
  assert.throws(() => loadMaster({ INF512_MASTER_KEY: "tooshort" }), Inf512KeyError);
  assert.throws(() => loadMaster({ INF512_MASTER_KEY: "Z" + "a".repeat(127) }), Inf512KeyError); // 128 chars, but not hex-safe set
  assert.throws(() => loadMaster({ INF512_MASTER_KEY: "ab".repeat(31) }), Inf512KeyError); // 62 hex = 31 bytes
});

test("loadMaster accepts the two documented encodings", () => {
  const raw = Uint8Array.from({ length: 64 }, (_, i) => i * 3 + 1);
  const hx = Buffer.from(raw).toString("hex");
  const b64 = Buffer.from(raw).toString("base64");
  assert.deepEqual(loadMaster({ INF512_MASTER_KEY: hx }), raw);
  assert.deepEqual(loadMaster({ INF512_MASTER_KEY: b64 }), raw);
  assert.deepEqual(loadMaster({ INF512_MASTER_KEY: `  ${hx.toUpperCase()} ` }), raw);
});

// ---------- migration + pruning ----------

test("migration: plaintext dumps sealed in place, already-sealed ones untouched", () => {
  const dir = freshDir();
  try {
    const old1 = "PGDMP legacy dump one" + "x".repeat(64);
    writeFileSync(join(dir, "cumulus_id-20261101.dump"), old1);
    writeFileSync(join(dir, "cumulus_id-20261102.dump"), Buffer.from(Uint8Array.from({ length: 200 }, (_, i) => i)));
    const pre = sealDump(master, utf8("already sealed into inf5"), "keep-me");
    writeFileSync(join(dir, "keep-me.dump.inf5"), pre);

    const moved = migrateLegacy(dir, master);

    assert.deepEqual(moved.sort(), ["cumulus_id-20261101.dump", "cumulus_id-20261102.dump"]);
    assert.ok(!existsSync(join(dir, "cumulus_id-20261101.dump")), "plaintext original removed");
    assert.ok(!existsSync(join(dir, "cumulus_id-20261102.dump")), "plaintext original removed");
    const sealed = readdirSync(dir).filter((f) => f.endsWith(".dump.inf5")).sort();
    assert.deepEqual(sealed, ["cumulus_id-20261101.dump.inf5", "cumulus_id-20261102.dump.inf5", "keep-me.dump.inf5"]);
    const back1 = openDump(master, new Uint8Array(readFileSync(join(dir, "cumulus_id-20261101.dump.inf5"))),
      envelopeId("cumulus_id-20261101.dump.inf5"));
    assert.equal(unutf8(back1.subarray(0, 21)), "PGDMP legacy dump one");

    // re-running migrates nothing new (idempotent)
    assert.deepEqual(migrateLegacy(dir, master), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("migration never overwrites an existing sealed dump with the same stem", () => {
  const dir = freshDir();
  try {
    mkdirSync(dir, { recursive: true });
    const today = "cumulus_id-20261212";
    const fresh = sealDump(master, utf8("fresh nightly dump " + "y".repeat(64)), today);
    writeFileSync(join(dir, `${today}.dump.inf5`), fresh);
    writeFileSync(join(dir, `${today}.dump`), "PGDMP same-day legacy" + "z".repeat(64));

    assert.equal(legacyTargetId(dir, today), `${today}-legacy`);
    assert.deepEqual(migrateLegacy(dir, master), [`${today}.dump`]);

    assert.deepEqual(new Uint8Array(readFileSync(join(dir, `${today}.dump.inf5`))), fresh, "fresh backup untouched");
    const legacyFile = `${today}-legacy.dump.inf5`;
    const back = openDump(master, new Uint8Array(readFileSync(join(dir, legacyFile))), envelopeId(legacyFile));
    assert.equal(unutf8(back.subarray(0, 21)), "PGDMP same-day legacy");
    assert.ok(!existsSync(join(dir, `${today}.dump`)), "plaintext original removed");

    // a second same-day collision gets a numbered name, still nothing clobbered
    writeFileSync(join(dir, `${today}.dump`), "PGDMP second legacy" + "w".repeat(64));
    assert.deepEqual(migrateLegacy(dir, master), [`${today}.dump`]);
    assert.ok(existsSync(join(dir, `${today}-legacy-2.dump.inf5`)));
    assert.ok(existsSync(join(dir, legacyFile)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("prune keeps the newest KEEP sealed dumps by date prefix", () => {
  const dir = freshDir();
  try {
    mkdirSync(dir, { recursive: true });
    const names = ["20261125", "20261126", "20261127", "20261128", "20261129", "20261130", "20261201", "20261202", "20261203"];
    for (const d of names) writeFileSync(join(dir, `cumulus_id-${d}.dump.inf5`), Buffer.from("x"));
    writeFileSync(join(dir, "unrelated.txt"), "stays");
    prune(dir);
    const left = readdirSync(dir).sort();
    assert.deepEqual(left, [
      "cumulus_id-20261127.dump.inf5",
      "cumulus_id-20261128.dump.inf5",
      "cumulus_id-20261129.dump.inf5",
      "cumulus_id-20261130.dump.inf5",
      "cumulus_id-20261201.dump.inf5",
      "cumulus_id-20261202.dump.inf5",
      "cumulus_id-20261203.dump.inf5",
      "unrelated.txt",
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- restored plaintext must not be exposed ----------

test("open writes plaintext owner-only and never follows a planted temp symlink",
  { skip: process.platform === "win32" && "POSIX permissions" }, () => {
  const dir = freshDir();
  try {
    const data = utf8("PGDMP restored account data " + "x".repeat(64));
    const sealed = join(dir, "cumulus_id-20261206.dump.inf5");
    writeFileSync(sealed, sealDump(master, data, "cumulus_id-20261206"));
    const out = join(dir, "restored.dump");
    const victim = join(dir, "victim");
    writeFileSync(victim, "untouched");
    symlinkSync(victim, `${out}.tmp`);
    writeFileSync(out, "stale");
    chmodSync(out, 0o644);

    execFileSync(process.execPath, [join(REPO, "scripts", "inf512-backup.mjs"), "open", sealed, out], {
      env: { ...process.env, INF512_MASTER_KEY: Buffer.from(master).toString("hex") },
    });

    assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.deepEqual(new Uint8Array(readFileSync(out)), data);
    assert.equal(readFileSync(victim, "utf8"), "untouched");
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), ["restored.dump.tmp"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- verify must authenticate, not just parse the header ----------

test("verifyEnvelope: header-only without a key, full MAC check with one", () => {
  const dir = freshDir();
  try {
    const id = "cumulus_id-20261207";
    const file = join(dir, `${id}.dump.inf5`);
    const env_ = sealDump(master, utf8("PGDMP " + "y".repeat(200)), id);
    writeFileSync(file, env_);
    const key = { INF512_MASTER_KEY: Buffer.from(master).toString("hex") };

    assert.deepEqual(verifyEnvelope(file, {}).authenticated, false);
    assert.equal(verifyEnvelope(file, key).authenticated, true);
    assert.match(verifyEnvelope(file, key).header, /xts\+hmac/);

    // A flipped ciphertext byte keeps the header valid: header-only passes, keyed verify must not.
    const t = Buffer.from(env_);
    t[t.length - 70] ^= 1;
    writeFileSync(file, t);
    assert.equal(verifyEnvelope(file, {}).authenticated, false);
    assert.throws(() => verifyEnvelope(file, key), F.Inf5Error);

    // Renamed to another date: the id bound in the info string no longer matches.
    writeFileSync(file, env_);
    const renamed = join(dir, "cumulus_id-20261208.dump.inf5");
    writeFileSync(renamed, env_);
    assert.throws(() => verifyEnvelope(renamed, key), F.Inf5Error);

    // Wrong key fails; a set-but-garbage key fails loudly as a key error.
    const other = { INF512_MASTER_KEY: Buffer.from(N.randomMaster()).toString("hex") };
    assert.throws(() => verifyEnvelope(file, other), F.Inf5Error);
    assert.throws(() => verifyEnvelope(file, { INF512_MASTER_KEY: "nope" }), Inf512KeyError);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("verify CLI: exit 2 on a tampered envelope with a key, writes nothing", () => {
  const dir = freshDir();
  try {
    const id = "cumulus_id-20261209";
    const file = join(dir, `${id}.dump.inf5`);
    const env_ = Buffer.from(sealDump(master, utf8("PGDMP " + "z".repeat(300)), id));
    writeFileSync(file, env_);
    const cli = join(REPO, "scripts", "inf512-backup.mjs");
    const run = (extra) => spawnSync(process.execPath, [cli, "verify", file], {
      env: { ...process.env, INF512_MASTER_KEY: "", ...extra }, encoding: "utf8",
    });
    const key = { INF512_MASTER_KEY: Buffer.from(master).toString("hex") };

    let r = run(key);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /MAC ok \(authenticated\)/);
    r = run({});
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /header only/);

    env_[env_.length - 70] ^= 1;
    writeFileSync(file, env_);
    r = run(key);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /verify failed/);
    assert.deepEqual(readdirSync(dir), [`${id}.dump.inf5`]);

    r = spawnSync(process.execPath, [cli, "verify", join(dir, "missing.inf5")], { encoding: "utf8" });
    assert.equal(r.status, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- a fresh backup is read back before anything old is pruned ----------

test("writeSealedVerified: bad seal never lands, never replaces, leaves no temp file", () => {
  const dir = freshDir();
  try {
    mkdirSync(dir, { recursive: true });
    const id = "cumulus_id-20261210";
    const target = join(dir, `${id}.dump.inf5`);
    const plain = Buffer.from("PGDMP " + "q".repeat(300));

    writeSealedVerified(target, master, plain, id);
    const good = readFileSync(target);
    assert.deepEqual(new Uint8Array(openDump(master, good, id)), new Uint8Array(plain));
    if (process.platform !== "win32") assert.equal(statSync(target).mode & 0o777, 0o600);

    // corrupt bytes on the way to disk (flipped ciphertext byte)
    const flip = (m, p, i) => { const e = Buffer.from(sealDump(m, p, i)); e[e.length - 70] ^= 1; return e; };
    assert.throws(() => writeSealedVerified(target, master, plain, id, flip), Inf512SelfCheckError);
    // truncated write
    const short = (m, p, i) => sealDump(m, p, i).subarray(0, 100);
    assert.throws(() => writeSealedVerified(target, master, plain, id, short), Inf512SelfCheckError);
    // sealed under the wrong id (would never open under this file name)
    const wrongId = (m, p) => sealDump(m, p, "cumulus_id-19700101");
    assert.throws(() => writeSealedVerified(target, master, plain, id, wrongId), Inf512SelfCheckError);
    // authentic envelope but not of this dump
    const other = (m, _p, i) => sealDump(m, Buffer.from("PGDMP something else entirely " + "r".repeat(64)), i);
    assert.throws(() => writeSealedVerified(target, master, plain, id, other), /does not round-trip/);

    assert.deepEqual(readFileSync(target), good, "existing backup untouched");
    assert.deepEqual(readdirSync(dir), [`${id}.dump.inf5`], "no temp files left");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("writeSealedVerified: flushes the file before the rename and the directory after it", () => {
  const dir = freshDir();
  try {
    mkdirSync(dir, { recursive: true });
    const id = "cumulus_id-20261210";
    const target = join(dir, `${id}.dump.inf5`);
    const plain = Buffer.from("PGDMP " + "q".repeat(300));

    const calls = [];
    const record = (path) => { calls.push({ path, landed: existsSync(target) }); flushPath(path); };
    writeSealedVerified(target, master, plain, id, sealDump, record);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].path.startsWith(`${target}.`) && calls[0].path.endsWith(".tmp"), calls[0].path);
    assert.equal(calls[0].landed, false, "file is flushed before it takes its name");
    assert.deepEqual(calls[1], { path: dir, landed: true });

    // A file that cannot be flushed never replaces the good one.
    const good = readFileSync(target);
    const fail = () => { throw new Error("EIO: fsync failed"); };
    assert.throws(() => writeSealedVerified(target, master, plain, id, sealDump, fail), /EIO/);
    assert.deepEqual(readFileSync(target), good);
    assert.deepEqual(readdirSync(dir), [`${id}.dump.inf5`], "no temp files left");

    // A directory that cannot be flushed fails the call, so the caller prunes and deletes nothing.
    const failDir = (path) => { if (path === dir) throw new Error("EIO: dir fsync failed"); };
    assert.throws(() => writeSealedVerified(target, master, plain, id, sealDump, failDir), /EIO/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("backup CLI: seals + prunes on success; on a failed write exits 2 and prunes nothing",
  { skip: process.platform === "win32" && "sh pg_dump stub" }, () => {
  const dir = freshDir();
  try {
    const bdir = join(dir, "backups");
    mkdirSync(bdir, { recursive: true, mode: 0o700 });
    const stub = join(dir, "pg_dump");
    writeFileSync(stub, "#!/bin/sh\nprintf 'PGDMP fake custom-format archive payload for the backup CLI test'\n", { mode: 0o755 });
    const old = ["20261101", "20261102", "20261103", "20261104", "20261105", "20261106", "20261107", "20261108"]
      .map((d) => `cumulus_id-${d}.dump.inf5`);
    for (const f of old) writeFileSync(join(bdir, f), sealDump(master, utf8("PGDMP old " + "o".repeat(64)), envelopeId(f)));
    const cli = join(REPO, "scripts", "inf512-backup.mjs");
    const run = () => spawnSync(process.execPath, [cli, "backup"], {
      env: { ...process.env, CID_PG_DUMP: stub, CID_BACKUP_DIR: bdir,
        INF512_MASTER_KEY: Buffer.from(master).toString("hex") },
      encoding: "utf8",
    });
    const today = `${stem()}.dump.inf5`;

    // Failure: today's target path is occupied by a directory, so the rename fails.
    mkdirSync(join(bdir, today));
    let r = run();
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /nothing pruned/);
    assert.deepEqual(readdirSync(bdir).filter((f) => f !== today).sort(), old, "no old backup pruned, no temp left");
    rmSync(join(bdir, today), { recursive: true });

    // Success: fresh backup restores, the oldest two rotate out (KEEP=7).
    r = run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /read-back verified/);
    const left = readdirSync(bdir).sort();
    assert.equal(left.length, 7);
    assert.ok(!left.includes(old[0]) && !left.includes(old[1]));
    assert.equal(left.at(-1), today);
    assert.match(unutf8(openDump(master, readFileSync(join(bdir, today)), envelopeId(today))), /^PGDMP fake/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("checkBackupDir: refuses symlinked, non-dir, missing, loose-mode and foreign-owned dirs",
  { skip: process.platform === "win32" && "POSIX modes/symlinks" }, () => {
  const dir = freshDir();
  try {
    const ok = join(dir, "backups");
    mkdirSync(ok, { mode: 0o700 });
    chmodSync(ok, 0o700);
    assert.ok(checkBackupDir(ok).isDirectory(), "0700 dir owned by us is accepted");

    const link = join(dir, "link");
    symlinkSync(ok, link);
    assert.throws(() => checkBackupDir(link), (e) => e instanceof Inf512DirError && /symlink/.test(e.message));

    const file = join(dir, "file");
    writeFileSync(file, "x");
    assert.throws(() => checkBackupDir(file), /not a directory/);
    assert.throws(() => checkBackupDir(join(dir, "missing")), /not accessible/);

    for (const mode of [0o750, 0o705, 0o755, 0o777]) {
      chmodSync(ok, mode);
      assert.throws(() => checkBackupDir(ok), /group\/world-accessible/, mode.toString(8));
    }
    chmodSync(ok, 0o700);
    const mine = statSync(ok).uid;
    assert.throws(() => checkBackupDir(ok, { uid: mine + 1 }), /owned by uid/);
    assert.doesNotThrow(() => checkBackupDir(ok, { uid: mine }));
    // win32 keeps only the symlink/type checks
    chmodSync(ok, 0o777);
    assert.doesNotThrow(() => checkBackupDir(ok, { platform: "win32" }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("backup CLI: an unsafe backups dir exits 2 before pg_dump runs and prunes nothing",
  { skip: process.platform === "win32" && "sh pg_dump stub" }, () => {
  const dir = freshDir();
  try {
    const bdir = join(dir, "backups");
    mkdirSync(bdir, { mode: 0o700 });
    const marker = join(dir, "pg_dump-ran");
    const stub = join(dir, "pg_dump");
    writeFileSync(stub, `#!/bin/sh\ntouch '${marker}'\nprintf 'PGDMP fake custom-format archive payload for the unsafe dir test'\n`, { mode: 0o755 });
    const old = ["20261101", "20261102", "20261103", "20261104", "20261105", "20261106", "20261107", "20261108"]
      .map((d) => `cumulus_id-${d}.dump.inf5`);
    for (const f of old) writeFileSync(join(bdir, f), sealDump(master, utf8("PGDMP old " + "o".repeat(64)), envelopeId(f)));
    const cli = join(REPO, "scripts", "inf512-backup.mjs");
    const run = (target) => spawnSync(process.execPath, [cli, "backup"], {
      env: { ...process.env, CID_PG_DUMP: stub, CID_BACKUP_DIR: target,
        INF512_MASTER_KEY: Buffer.from(master).toString("hex") },
      encoding: "utf8",
    });

    chmodSync(bdir, 0o755);
    let r = run(bdir);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /mode 0755.*nothing dumped, nothing pruned/);

    chmodSync(bdir, 0o700);
    const link = join(dir, "backups-link");
    symlinkSync(bdir, link);
    r = run(link);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /symlink/);

    assert.ok(!existsSync(marker), "pg_dump must not run against an unsafe dir");
    assert.deepEqual(readdirSync(bdir).sort(), old, "nothing written, nothing pruned");

    r = run(bdir); // sanity: the same dir at 0700 works
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(existsSync(marker));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("checkFreshness: only a recent, sealed, dated backup counts", () => {
  const dir = freshDir();
  try {
    const stale = (re, opts) => assert.throws(() => checkFreshness(dir, opts),
      (e) => e instanceof Inf512StaleError && re.test(e.message));
    const put = (name, ageHours, body = sealDump(master, utf8("PGDMP " + "f".repeat(64)), envelopeId(name))) => {
      const file = join(dir, name);
      writeFileSync(file, body);
      const at = new Date(Date.now() - ageHours * 3_600_000);
      utimesSync(file, at, at);
      return file;
    };
    stale(/no sealed backup/);
    put("cumulus_id-20261101.dump.inf5", 50);
    stale(/50\.0h old \(limit 26h\)/);
    assert.doesNotThrow(() => checkFreshness(dir, { maxAgeHours: 51 }));
    // A just-migrated legacy file or a plaintext dump must not hide a stopped job.
    put("cumulus_id-20261101-legacy.dump.inf5", 0);
    put("cumulus_id-20261102.dump", 0, utf8("PGDMP plaintext " + "p".repeat(64)));
    stale(/50\.0h old/);
    const good = put("cumulus_id-20261103.dump.inf5", 2);
    assert.equal(checkFreshness(dir).file, good);
    // The newest name decides, even when an older one is fine: an empty or unsealed file fails.
    put("cumulus_id-20261104.dump.inf5", 0, new Uint8Array(0));
    stale(/not an INF5 envelope/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("status CLI: exit 0 with a fresh backup and no key; exit 2 when stale or misused", () => {
  const dir = freshDir();
  try {
    const bdir = join(dir, "backups");
    mkdirSync(bdir, { mode: 0o700 });
    const cli = join(REPO, "scripts", "inf512-backup.mjs");
    const env = { ...process.env, CID_BACKUP_DIR: bdir };
    delete env.INF512_MASTER_KEY;
    const run = (...args) => spawnSync(process.execPath, [cli, "status", ...args], { env, encoding: "utf8" });

    let r = run();
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /no sealed backup/);

    const file = join(bdir, "cumulus_id-20261101.dump.inf5");
    writeFileSync(file, sealDump(master, utf8("PGDMP " + "s".repeat(64)), envelopeId(file)));
    r = run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /backup ok/);

    const old = new Date(Date.now() - 30 * 3_600_000);
    utimesSync(file, old, old);
    assert.equal(run().status, 2);
    assert.equal(run("48").status, 0);
    for (const bad of ["0", "-1", "soon"]) assert.match(run(bad).stderr, /positive number/, bad);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
