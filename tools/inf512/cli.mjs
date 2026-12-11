#!/usr/bin/env node
// inf512 CLI. Master key: 64 raw bytes (or 128 hex chars) in the file named by INF512_MASTER_KEY_FILE.
//   cli.mjs genkey <file>                        create a new 64-byte master key (mode 0600, never overwrites)
//   cli.mjs seal  <product> <purpose> <id> [in|-] [out|-]   XTS+HMAC file (stdin/stdout streaming)
//   cli.mjs open  <product> <purpose> <id> <in> [out|-]     verify HMAC, then decrypt
//   cli.mjs seal-record / open-record  same args, AES-256-GCM (small files such as keys)
//   cli.mjs migrate <product> <purpose> <glob-dir> <ext>    seal plain *.<ext> in dir -> *.<ext>.inf5, verify, remove plain
import fs from 'node:fs';
import path from 'node:path';
import { Sealer, assertMaster, info, newMasterKey, openBuffer, openRecord, sealRecord, isInf5, sealBuffer } from './inf512.mjs';

function master() {
  const f = process.env.INF512_MASTER_KEY_FILE;
  if (!f) throw new Error('set INF512_MASTER_KEY_FILE');
  let raw = fs.readFileSync(f);
  if (raw.length !== 64) raw = Buffer.from(raw.toString('utf8').trim(), 'hex');
  assertMaster(raw);
  return raw;
}
const readIn = (p) => (!p || p === '-' ? fs.readFileSync(0) : fs.readFileSync(p));
const writeOut = (p, b) => (!p || p === '-' ? process.stdout.write(b) : fs.writeFileSync(p, b, { mode: 0o600 }));
async function sealStream(m, label, inp, outp) {
  const s = new Sealer(m, label);
  const out = !outp || outp === '-' ? 1 : fs.openSync(outp, 'w', 0o600);
  const src = !inp || inp === '-' ? process.stdin : fs.createReadStream(inp);
  for await (const chunk of src) fs.writeSync(out, s.push(chunk));
  fs.writeSync(out, s.finish());
  if (out !== 1) fs.closeSync(out);
}
const [cmd, product, purpose, id, a, b] = process.argv.slice(2);
try {
  if (cmd === 'genkey') {
    const fd = fs.openSync(product, 'wx', 0o600); fs.writeSync(fd, newMasterKey()); fs.closeSync(fd);
  } else if (cmd === 'seal') await sealStream(master(), info(product, purpose, id), a, b);
  else if (cmd === 'open') writeOut(b, openBuffer(master(), info(product, purpose, id), readIn(a)));
  else if (cmd === 'seal-record') writeOut(b, sealRecord(master(), info(product, purpose, id), readIn(a)));
  else if (cmd === 'open-record') writeOut(b, openRecord(master(), info(product, purpose, id), readIn(a)));
  else if (cmd === 'migrate') {
    const m = master(), dir = purpose, ext = id;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.' + ext))) {
      const p = path.join(dir, f), plain = fs.readFileSync(p);
      if (isInf5(plain)) continue;
      const blob = sealBuffer(m, info(product, 'backup', f), plain);
      if (!openBuffer(m, info(product, 'backup', f), blob).equals(plain)) throw new Error('verify failed: ' + f);
      fs.writeFileSync(p + '.inf5', blob, { mode: 0o600 });
      fs.unlinkSync(p); console.error('sealed ' + f);
    }
  } else { console.error('usage: see header of cli.mjs'); process.exit(2); }
} catch (e) { console.error(e.message); process.exit(1); }
