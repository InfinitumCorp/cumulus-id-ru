import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startOntologyService, shutdownOntologyService } from '../tools/ontology/service.mjs';

const TOKEN = 'test-token-security-admin-0001';
const setup = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-shut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pfile = join(dir, 'principals.json');
  writeFileSync(pfile, JSON.stringify({ principals: [{ tokenSha256: createHash('sha256').update(TOKEN).digest('hex'), id: 'u:sec', roles: ['security_admin'] }] }));
  chmodSync(pfile, 0o600);
  return { dir, pfile };
};

test('shutdown closes a server holding an idle keep-alive connection promptly', async (t) => {
  const { dir, pfile } = setup(t);
  const server = await startOntologyService({ dataDir: join(dir, 'data'), principalsFile: pfile });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  await new Promise((ok, bad) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: '/ontology/schema', agent, headers: { authorization: `Bearer ${TOKEN}` } }, (res) => { res.resume(); res.on('end', ok); }).on('error', bad);
  });
  const t0 = Date.now();
  await shutdownOntologyService(server, { graceMs: 4000 });
  assert.ok(Date.now() - t0 < 2000, 'idle keep-alive must not delay shutdown');
  assert.equal(server.listening, false);
});

test('shutdown force-closes a stalled request after the grace period', async (t) => {
  const { dir, pfile } = setup(t);
  const server = await startOntologyService({ dataDir: join(dir, 'data'), principalsFile: pfile });
  const sock = await new Promise((ok, bad) => {
    const s = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/ontology/actions/revoke_session', headers: { 'content-length': 100, authorization: `Bearer ${TOKEN}` } });
    s.on('error', () => {});
    s.on('socket', () => ok(s));
    s.write('{');
  });
  t.after(() => sock.destroy());
  await new Promise((r) => setTimeout(r, 100));
  await shutdownOntologyService(server, { graceMs: 200 });
  assert.equal(server.listening, false);
});
