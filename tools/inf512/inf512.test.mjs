import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as m from './inf512.mjs';

const hex = (s) => Buffer.from(s.replace(/\s/g, ''), 'hex');
const L = m.info('cumulus-id-ru', 'backup', 'a.dump');
const K = () => m.newMasterKey();
const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs');

test('IEEE 1619 AES-256-XTS known answer (vector 10, first 32 bytes)', () => {
  const key = hex('2718281828459045235360287471352662497757247093699959574966967627' + '3141592653589793238462643383279502884197169399375105820974944592');
  const pt = Buffer.alloc(512); for (let i = 0; i < 512; i++) pt[i] = i & 255;
  const ct = m.xtsSector(key, 0xff, pt);
  assert.equal(ct.subarray(0, 32).toString('hex'), '1c3b3a102f770386e4836c99e370cf9bea00803f5e482357a4ae12d414a3e63b');
  assert.ok(m.xtsSector(key, 0xff, ct, true).equals(pt));
});
test('SHA-512 and HMAC-SHA-512 known answers (FIPS 180, RFC 4231 case 1)', () => {
  assert.equal(m.sha512(Buffer.from('abc')).toString('hex').slice(0, 32), 'ddaf35a193617abacc417349ae204131');
  const mac = createHmac('sha512', Buffer.alloc(20, 0x0b)).update('Hi There').digest('hex');
  assert.equal(mac.slice(0, 32), '87aa7cdea5ef619d4ff0b4241a1d6cb0');
});
test('HKDF-SHA-512 matches RFC 5869 construction', () => {
  const ikm = Buffer.alloc(64, 1), salt = Buffer.alloc(32, 2), inf = 'x';
  const prk = createHmac('sha512', salt).update(ikm).digest();
  const t1 = createHmac('sha512', prk).update(Buffer.concat([Buffer.from(inf), Buffer.from([1])])).digest();
  assert.ok(m.deriveKeys(ikm, salt, inf, 64).equals(t1));
});
test('round trip at sector boundaries', () => {
  const k = K();
  for (const n of [0, 1, 15, 16, 17, 4095, 4096, 4097, 8192, 20001]) {
    const d = Buffer.alloc(n).map((_, i) => (i * 7) & 255);
    assert.ok(m.openBuffer(k, L, m.sealBuffer(k, L, d)).equals(d), 'len ' + n);
  }
});
test('streaming sealer equals buffer format and chunking does not matter', () => {
  const k = K(), d = Buffer.alloc(10000, 9), s = new m.Sealer(k, L);
  const blob = Buffer.concat([s.push(d.subarray(0, 3)), s.push(d.subarray(3, 5000)), s.push(d.subarray(5000)), s.finish()]);
  assert.ok(m.openBuffer(k, L, blob).equals(d));
});
test('tamper: every region bit flip fails', () => {
  const k = K(), blob = m.sealBuffer(k, L, Buffer.alloc(5000, 3));
  for (const pos of [0, 5, 20, m.XTS_HEADER_LEN + 1, 3000, blob.length - 70, blob.length - 1]) {
    const bad = Buffer.from(blob); bad[pos] ^= 1;
    assert.throws(() => m.openBuffer(k, L, bad), /inf512/);
  }
  assert.throws(() => m.openBuffer(k, L, blob.subarray(0, blob.length - 1)), /inf512/);
});
test('wrong key and wrong label fail', () => {
  const blob = m.sealBuffer(K(), L, Buffer.from('secret'));
  assert.throws(() => m.openBuffer(K(), L, blob), /authentication/);
  const k = K(), b2 = m.sealBuffer(k, L, Buffer.from('secret'));
  assert.throws(() => m.openBuffer(k, m.info('cumulus-id-ru', 'backup', 'b.dump'), b2), /authentication/);
});
test('equal XTS halves and bad master keys are rejected', () => {
  const half = Buffer.alloc(32, 5);
  assert.throws(() => m.xtsSector(Buffer.concat([half, half]), 0, Buffer.alloc(16)), /halves/);
  assert.throws(() => m.deriveKeys(Buffer.alloc(32, 1), Buffer.alloc(32), 'x', 64), /64 bytes/);
  assert.throws(() => m.deriveKeys(Buffer.alloc(64), Buffer.alloc(32), 'x', 64), /all zero/);
});
test('salts, tweaks and nonces are unique', () => {
  const k = K(), d = Buffer.alloc(100, 1);
  assert.notDeepEqual(m.sealBuffer(k, L, d).subarray(8, 40), m.sealBuffer(k, L, d).subarray(8, 40));
  const key = Buffer.concat([Buffer.alloc(32, 1), Buffer.alloc(32, 2)]), p = Buffer.alloc(32, 0);
  assert.notDeepEqual(m.xtsSector(key, 0, p), m.xtsSector(key, 1, p));
  const n = new Set(); for (let i = 0; i < 200; i++) n.add(m.sealRecord(k, L, d).subarray(40, 52).toString('hex'));
  assert.equal(n.size, 200);
});
test('GCM record: round trip, tamper, AAD label', () => {
  const k = K(), r = m.sealRecord(k, L, Buffer.from('{"kty":"EC"}'));
  assert.equal(m.openRecord(k, L, r).toString(), '{"kty":"EC"}');
  const bad = Buffer.from(r); bad[bad.length - 20] ^= 1;
  assert.throws(() => m.openRecord(k, L, bad), /authentication/);
  assert.throws(() => m.openRecord(k, m.info('cumulus-id-ru', 'other', 'x'), r), /authentication/);
});
test('CLI: seal from stdin, open, migrate plaintext dumps without data loss', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inf5-')), kf = path.join(dir, 'master.key');
  const run = (args, input) => spawnSync(process.execPath, [cli, ...args], { input, env: { ...process.env, INF512_MASTER_KEY_FILE: kf } });
  assert.equal(run(['genkey', kf]).status, 0);
  assert.notEqual(run(['genkey', kf]).status, 0, 'genkey never overwrites');
  const data = Buffer.alloc(9000, 42);
  const sealed = run(['seal', 'cumulus-id-ru', 'backup', 'x.dump'], data);
  assert.equal(sealed.status, 0);
  fs.writeFileSync(path.join(dir, 'x.inf5'), sealed.stdout);
  assert.ok(run(['open', 'cumulus-id-ru', 'backup', 'x.dump', path.join(dir, 'x.inf5')]).stdout.equals(data));
  fs.writeFileSync(path.join(dir, 'old.dump'), data);
  assert.equal(run(['migrate', 'cumulus-id-ru', dir, 'dump']).status, 0);
  assert.ok(!fs.existsSync(path.join(dir, 'old.dump')));
  const o = run(['open', 'cumulus-id-ru', 'backup', 'old.dump', path.join(dir, 'old.dump.inf5')]);
  assert.ok(o.stdout.equals(data));
  fs.rmSync(dir, { recursive: true });
});
