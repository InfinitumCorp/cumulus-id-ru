// inf512-v1: 512-bit key material for Infinitum products.
// AES-256-XTS (512-bit key) + SHA-512 / HKDF-SHA-512 / HMAC-SHA-512, via Node's built-in crypto only.
// There is no "AES-512". XTS has no authentication, so every XTS file carries HMAC-SHA-512.
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

export const FORMAT = 'inf512-v1';
export const MAGIC = Buffer.from('INF5');
export const VERSION = 1;
export const MODE_XTS_FILE = 1; // AES-256-XTS + HMAC-SHA-512 (files, dumps, volumes)
export const MODE_GCM_RECORD = 2; // AES-256-GCM (small records, keys, tokens)
const KDF_HKDF_SHA512 = 1;
const MAC_HMAC_SHA512 = 1;
export const SECTOR = 4096;
const SALT_LEN = 32;
export const XTS_HEADER_LEN = 4 + 4 + SALT_LEN + 4; // magic ver mode kdf mac | salt | sector size
export const TRAILER_LEN = 8 + 64; // plaintext length | HMAC-SHA-512

export function assertMaster(master) {
  if (!Buffer.isBuffer(master) || master.length !== 64) throw new Error('inf512: master key must be exactly 64 bytes (512 bits)');
  if (master.equals(Buffer.alloc(64))) throw new Error('inf512: master key is all zero');
}
export const newMasterKey = () => randomBytes(64);

export function info(product, purpose, id = '') {
  for (const p of [product, purpose, id]) if (String(p).includes('|')) throw new Error('inf512: "|" not allowed in labels');
  return `${FORMAT}|${product}|${purpose}|${id}`;
}
// HKDF-SHA-512: distinct subkeys per purpose/object, salted per file.
export function deriveKeys(master, salt, infoStr, length) {
  assertMaster(master);
  return Buffer.from(hkdfSync('sha512', master, salt, infoStr, length));
}
export function ctEqual(a, b) {
  return a.length === b.length && timingSafeEqual(a, b);
}
export const sha512 = (buf) => createHash('sha512').update(buf).digest();

// ---- AES-256-XTS (512-bit key), one 4096-byte sector at a time, tweak = sector number (16 bytes LE) ----
export function assertXtsKey(key) {
  if (key.length !== 64) throw new Error('inf512: XTS key must be 64 bytes');
  if (ctEqual(key.subarray(0, 32), key.subarray(32))) throw new Error('inf512: XTS key halves must differ');
}
const tweak = (n) => { const t = Buffer.alloc(16); t.writeBigUInt64LE(BigInt(n), 0); return t; };
export function xtsSector(key, sectorNo, data, decrypt = false) {
  assertXtsKey(key);
  if (data.length < 16) throw new Error('inf512: XTS needs at least 16 bytes');
  const c = (decrypt ? createDecipheriv : createCipheriv)('aes-256-xts', key, tweak(sectorNo));
  c.setAutoPadding(false);
  return Buffer.concat([c.update(data), c.final()]);
}

// ---- XTS file format: header | ciphertext (zero-padded to 16) | plaintext length (u64 BE) | HMAC-SHA-512 ----
function xtsHeader(salt) {
  const h = Buffer.alloc(XTS_HEADER_LEN);
  MAGIC.copy(h, 0); h[4] = VERSION; h[5] = MODE_XTS_FILE; h[6] = KDF_HKDF_SHA512; h[7] = MAC_HMAC_SHA512;
  salt.copy(h, 8); h.writeUInt32BE(SECTOR, 8 + SALT_LEN);
  return h;
}
function fileKeys(master, salt, infoStr) {
  const k = deriveKeys(master, salt, infoStr, 128);
  return { xts: k.subarray(0, 64), mac: k.subarray(64) };
}
export class Sealer {
  constructor(master, infoStr, salt = randomBytes(SALT_LEN)) {
    this.keys = fileKeys(master, salt, infoStr);
    assertXtsKey(this.keys.xts);
    this.header = xtsHeader(salt);
    this.mac = createHmac('sha512', this.keys.mac).update(this.header);
    this.buf = Buffer.alloc(0); this.sector = 0; this.len = 0; this.started = false;
  }
  _emit(plain) {
    const ct = xtsSector(this.keys.xts, this.sector++, plain);
    this.mac.update(ct);
    return ct;
  }
  push(data) {
    const out = [];
    if (!this.started) { out.push(this.header); this.started = true; }
    this.len += data.length;
    this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : data;
    while (this.buf.length > SECTOR) { out.push(this._emit(this.buf.subarray(0, SECTOR))); this.buf = this.buf.subarray(SECTOR); }
    return Buffer.concat(out);
  }
  finish() {
    const out = [];
    if (!this.started) { out.push(this.header); this.started = true; }
    const padded = Math.max(16, Math.ceil(this.buf.length / 16) * 16);
    const last = Buffer.alloc(padded); this.buf.copy(last);
    out.push(this._emit(last));
    const len = Buffer.alloc(8); len.writeBigUInt64BE(BigInt(this.len));
    this.mac.update(len);
    out.push(len, this.mac.digest());
    return Buffer.concat(out);
  }
}
export function parseXtsHeader(h) {
  if (h.length < XTS_HEADER_LEN || !h.subarray(0, 4).equals(MAGIC)) throw new Error('inf512: not an INF5 file');
  if (h[4] !== VERSION || h[5] !== MODE_XTS_FILE || h[6] !== KDF_HKDF_SHA512 || h[7] !== MAC_HMAC_SHA512) throw new Error('inf512: unsupported version or algorithm');
  if (h.readUInt32BE(8 + SALT_LEN) !== SECTOR) throw new Error('inf512: unsupported sector size');
  return h.subarray(8, 8 + SALT_LEN);
}
// Whole-buffer helpers (small inputs and tests). Verifies the HMAC before any decryption.
export function sealBuffer(master, infoStr, data) {
  const s = new Sealer(master, infoStr);
  return Buffer.concat([s.push(data), s.finish()]);
}
export function openBuffer(master, infoStr, blob) {
  const salt = parseXtsHeader(blob);
  if (blob.length < XTS_HEADER_LEN + 16 + TRAILER_LEN) throw new Error('inf512: truncated');
  const { xts, mac } = fileKeys(master, salt, infoStr);
  const body = blob.subarray(0, blob.length - 64);
  const tag = createHmac('sha512', mac).update(body).digest();
  if (!ctEqual(tag, blob.subarray(blob.length - 64))) throw new Error('inf512: authentication failed (wrong key, wrong label, or tampered)');
  const ct = blob.subarray(XTS_HEADER_LEN, blob.length - TRAILER_LEN);
  const len = Number(blob.readBigUInt64BE(blob.length - TRAILER_LEN));
  if (ct.length % 16 !== 0 || len > ct.length || ct.length - len > 15 + (len === 0 ? 16 : 0)) throw new Error('inf512: bad length');
  const out = [];
  for (let o = 0, n = 0; o < ct.length; o += SECTOR, n++) out.push(xtsSector(xts, n, ct.subarray(o, o + SECTOR), true));
  return Buffer.concat(out).subarray(0, len);
}

// ---- Records / keys / tokens: AES-256-GCM, random 96-bit nonce, AAD = info label ----
// INF5 | ver | mode=2 | kdf | mac | salt(32) | nonce(12) | ciphertext | tag(16)
export function sealRecord(master, infoStr, data) {
  const salt = randomBytes(SALT_LEN), nonce = randomBytes(12);
  const key = deriveKeys(master, salt, infoStr, 32);
  const c = createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(Buffer.from(infoStr));
  const ct = Buffer.concat([c.update(data), c.final()]);
  const h = Buffer.alloc(8); MAGIC.copy(h); h[4] = VERSION; h[5] = MODE_GCM_RECORD; h[6] = KDF_HKDF_SHA512; h[7] = MAC_HMAC_SHA512;
  return Buffer.concat([h, salt, nonce, ct, c.getAuthTag()]);
}
export function openRecord(master, infoStr, blob) {
  if (blob.length < 8 + SALT_LEN + 12 + 16 || !blob.subarray(0, 4).equals(MAGIC)) throw new Error('inf512: not an INF5 record');
  if (blob[4] !== VERSION || blob[5] !== MODE_GCM_RECORD) throw new Error('inf512: unsupported version or algorithm');
  const salt = blob.subarray(8, 8 + SALT_LEN), nonce = blob.subarray(8 + SALT_LEN, 20 + SALT_LEN);
  const key = deriveKeys(master, salt, infoStr, 32);
  const d = createDecipheriv('aes-256-gcm', key, nonce);
  d.setAAD(Buffer.from(infoStr));
  d.setAuthTag(blob.subarray(blob.length - 16));
  try { return Buffer.concat([d.update(blob.subarray(20 + SALT_LEN, blob.length - 16)), d.final()]); }
  catch { throw new Error('inf512: authentication failed (wrong key, wrong label, or tampered)'); }
}
export const isInf5 = (b) => b.length >= 4 && b.subarray(0, 4).equals(MAGIC);
