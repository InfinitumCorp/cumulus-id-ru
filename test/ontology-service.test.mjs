import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOntologyService, loadPrincipals, bearerAuthenticator, startOntologyService } from '../tools/ontology/service.mjs';
import { AuditLog } from '../tools/ontology.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const SEC = 'test-token-security-admin-0001';
const AGENT = 'test-token-agent-readonly-0002';
const doc = (extra = []) => JSON.stringify({ principals: [
  { tokenSha256: sha(SEC), id: 'u:sec', roles: ['security_admin'] },
  { tokenSha256: sha(AGENT), id: 'agent:copilot', roles: ['agent_readonly'] },
  ...extra,
] });

test('service: principals file is validated and only holds token hashes', () => {
  assert.equal(loadPrincipals(doc()).size, 2);
  assert.throws(() => loadPrincipals('nope'), TypeError);
  assert.throws(() => loadPrincipals('{}'), TypeError);
  assert.throws(() => loadPrincipals(JSON.stringify({ principals: [{ tokenSha256: 'abc', id: 'u:x' }] })), TypeError);
  const dup = { tokenSha256: sha(SEC), id: 'u:dup', roles: [] };
  assert.throws(() => loadPrincipals(doc([dup])), TypeError);
  const auth = bearerAuthenticator(loadPrincipals(doc()));
  const req = (h) => ({ headers: h ? { authorization: h } : {} });
  assert.equal(auth(req(`Bearer ${SEC}`)).id, 'u:sec');
  assert.equal(auth(req(`Bearer ${AGENT}`)).id, 'agent:copilot');
  for (const bad of [undefined, 'Bearer', 'Bearer short', `Basic ${SEC}`, `Bearer ${SEC}x`, `bearer ${SEC}`, `Bearer ${SEC} extra`]) {
    assert.equal(auth(req(bad)), null, String(bad));
  }
});

test('service: createOntologyService needs a data dir and a principal', () => {
  assert.throws(() => createOntologyService({ principals: loadPrincipals(doc()) }), TypeError);
  assert.throws(() => createOntologyService({ dataDir: tmpdir(), principals: new Map() }), TypeError);
});

test('service: real loopback server with bearer auth, action, audit and restart persistence', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-svc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pfile = join(dir, 'principals.json');
  writeFileSync(pfile, doc(), { mode: 0o600 });
  const data = join(dir, 'data');

  // First boot seeds the domain; add rows through the registry, then persist.
  const T = '2026-12-21T00:00:00.000Z';
  const svc = createOntologyService({ dataDir: data, principals: loadPrincipals(readFileSync(pfile, 'utf8')) });
  svc.registry.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  svc.registry.putObject('Account', { id: 'a1', identityId: 'i1', status: 'active', createdAt: T });
  svc.registry.putObject('Session', { id: 's1', accountId: 'a1', status: 'active', startedAt: T, expiresAt: '2026-12-30T00:00:00.000Z' });
  svc.registry.link('Identity-has-Account', 'i1', 'a1');
  svc.registry.link('Account-has-Session', 'a1', 's1');
  svc.save();

  const server = await startOntologyService({ dataDir: data, principalsFile: pfile });
  t.after(() => new Promise((ok) => server.close(ok)));
  assert.equal(server.address().address, '127.0.0.1');
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { token, body } = {}) => {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };

  assert.equal((await call('GET', '/ontology/schema')).status, 401);
  assert.equal((await call('GET', '/ontology/schema', { token: 'wrong-token-wrong-token' })).status, 401);
  assert.equal((await call('GET', '/elsewhere', { token: SEC })).status, 404);
  assert.equal((await call('GET', '/ontology/schema', { token: SEC })).status, 200);
  // The read-only agent cannot act.
  const denied = await call('POST', '/ontology/actions/revoke_session', { token: AGENT, body: { sessionId: "s1" } });
  assert.equal(denied.status, 403);
  const dry = await call('POST', '/ontology/actions/revoke_session?dryRun=1', { token: SEC, body: { sessionId: "s1" } });
  assert.equal(dry.status, 200);
  const done = await call('POST', '/ontology/actions/revoke_session', { token: SEC, body: { sessionId: "s1" } });
  assert.equal(done.status, 200);
  await new Promise((ok) => server.close(ok));

  // Restart: committed state and the verified audit chain survive.
  const again = createOntologyService({ dataDir: data, principals: loadPrincipals(readFileSync(pfile, 'utf8')) });
  assert.equal(again.registry.getObject('Session', 's1').status, 'revoked');
  assert.ok(again.audit.length >= 1);
  assert.doesNotThrow(() => AuditLog.open(join(data, 'audit.jsonl')));
  // The token itself is not stored anywhere in the data dir.
  assert.ok(!readFileSync(join(data, 'ontology.json'), 'utf8').includes(SEC));
  assert.ok(!readFileSync(join(data, 'audit.jsonl'), 'utf8').includes(SEC));
});

test('service applies slow-client limits and binds loopback only', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createHash } = await import('node:crypto');
  const { startOntologyService } = await import('../tools/ontology/service.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'onto-lim-'));
  const pf = join(dir, 'principals.json');
  writeFileSync(pf, JSON.stringify({ principals: [{ tokenSha256: createHash('sha256').update('t'.repeat(24)).digest('hex'), id: 'agent:x', roles: ['agent_readonly'], attributes: {} }] }), { mode: 0o600 });
  const server = await startOntologyService({ dataDir: join(dir, 'data'), principalsFile: pf });
  try {
    const assert = (await import('node:assert/strict')).default;
    assert.equal(server.address().address, '127.0.0.1');
    assert.equal(server.requestTimeout, 15_000);
    assert.equal(server.headersTimeout, 10_000);
    assert.equal(server.maxConnections, 128);
  } finally { await new Promise((r) => server.close(r)); }
});

test('principals file that is group/world-writable is refused', async () => {
  const { assertPrincipalsFileMode } = await import('../tools/ontology/service.mjs');
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const f = join(mkdtempSync(join(tmpdir(), 'ontp-')), 'p.json');
  writeFileSync(f, '{}');
  chmodSync(f, 0o666);
  assert.throws(() => assertPrincipalsFileMode(f), /writable/);
  chmodSync(f, 0o600);
  assert.doesNotThrow(() => assertPrincipalsFileMode(f));
});

test('principals file must be a regular file of sane size', async () => {
  const { assertPrincipalsFileMode } = await import('../tools/ontology/service.mjs');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'ontp-'));
  assert.throws(() => assertPrincipalsFileMode(dir), /regular file/);
  const big = join(dir, 'big.json');
  writeFileSync(big, 'x'.repeat(1_048_577), { mode: 0o600 });
  assert.throws(() => assertPrincipalsFileMode(big), /too large/);
});

test('service: a pre-existing group/world-readable data dir is tightened to 0700', { skip: process.platform === 'win32' }, async (t) => {
  const { mkdirSync, statSync, chmodSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'onto-mode-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, 'data');
  mkdirSync(data, { mode: 0o755 });
  chmodSync(data, 0o755);
  createOntologyService({ dataDir: data, principals: loadPrincipals(doc()) });
  assert.equal(statSync(data).mode & 0o777, 0o700);
});

test('service fallback 404 response carries nosniff and no-store headers', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-hdr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pfile = join(dir, 'principals.json');
  writeFileSync(pfile, doc(), { mode: 0o600 });
  const server = await startOntologyService({ dataDir: join(dir, 'data'), principalsFile: pfile });
  t.after(() => new Promise((ok) => server.close(ok)));
  const r = await fetch(`http://127.0.0.1:${server.address().port}/nowhere`);
  assert.equal(r.status, 404);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('loadPrincipals rejects two tokens sharing one principal id', () => {
  const doc = { principals: [
    { tokenSha256: sha('a'.repeat(20)), id: 'agent:x', roles: ['agent_readonly'] },
    { tokenSha256: sha('b'.repeat(20)), id: 'agent:x', roles: ['agent_readonly'] },
  ] };
  assert.throws(() => loadPrincipals(JSON.stringify(doc)), /duplicate principal id/);
});

test('loadPrincipals rejects one token hash shared by two principals', () => {
  const h = sha('c'.repeat(20));
  const d = { principals: [
    { tokenSha256: h, id: 'agent:a', roles: ['agent_readonly'] },
    { tokenSha256: h, id: 'agent:b', roles: ['agent_readonly'] },
  ] };
  assert.throws(() => loadPrincipals(JSON.stringify(d)), /duplicate tokenSha256/);
});

test('service rejects an oversized request body with 413', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-big-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pfile = join(dir, 'principals.json');
  writeFileSync(pfile, doc(), { mode: 0o600 });
  const server = await startOntologyService({ dataDir: join(dir, 'data'), principalsFile: pfile });
  t.after(() => new Promise((ok) => server.close(ok)));
  const r = await fetch(`http://127.0.0.1:${server.address().port}/ontology/tools/ontology_search`, {
    method: 'POST',
    headers: { authorization: `Bearer ${SEC}`, 'content-type': 'application/json' },
    body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }),
  });
  assert.equal(r.status, 413);
});

test('service: malformed JSON body is a 4xx client error and a missing token is 401', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pfile = join(dir, 'principals.json');
  writeFileSync(pfile, doc(), { mode: 0o600 });
  const server = await startOntologyService({ dataDir: join(dir, 'data'), principalsFile: pfile });
  t.after(() => new Promise((ok) => server.close(ok)));
  const url = `http://127.0.0.1:${server.address().port}/ontology/tools/ontology_search`;
  const bad = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${SEC}`, 'content-type': 'application/json' }, body: '{not json' });
  assert.ok(bad.status >= 400 && bad.status < 500, `got ${bad.status}`);
  const noTok = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noTok.status, 401);
});

test('service: unknown action and unsupported method are 4xx and never 5xx', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-unk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pfile = join(dir, 'principals.json');
  writeFileSync(pfile, doc(), { mode: 0o600 });
  const server = await startOntologyService({ dataDir: join(dir, 'data'), principalsFile: pfile });
  t.after(() => new Promise((ok) => server.close(ok)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const h = { authorization: `Bearer ${SEC}`, 'content-type': 'application/json' };
  const unk = await fetch(`${base}/ontology/actions/no_such_action`, { method: 'POST', headers: h, body: '{}' });
  assert.ok(unk.status >= 400 && unk.status < 500, `unknown action got ${unk.status}`);
  const del = await fetch(`${base}/ontology/schema`, { method: 'DELETE', headers: h });
  assert.ok(del.status >= 400 && del.status < 500, `DELETE got ${del.status}`);
});

test('service: a denied agent action and a dry-run leave the session active and the audit chain verifiable', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-deny-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pfile = join(dir, 'principals.json');
  writeFileSync(pfile, doc(), { mode: 0o600 });
  const data = join(dir, 'data');
  const T = '2026-12-21T00:00:00.000Z';
  const svc = createOntologyService({ dataDir: data, principals: loadPrincipals(readFileSync(pfile, 'utf8')) });
  svc.registry.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  svc.registry.putObject('Account', { id: 'a1', identityId: 'i1', status: 'active', createdAt: T });
  svc.registry.putObject('Session', { id: 's1', accountId: 'a1', status: 'active', startedAt: T, expiresAt: '2026-12-30T00:00:00.000Z' });
  svc.save();
  const before = svc.audit.length;
  const server = await startOntologyService({ dataDir: data, principalsFile: pfile });
  t.after(() => new Promise((ok) => server.close(ok)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, token) => fetch(base + path, { method: 'POST', body: JSON.stringify({ sessionId: 's1' }),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
  assert.equal((await post('/ontology/actions/revoke_session', AGENT)).status, 403);
  assert.equal((await post('/ontology/actions/revoke_session?dryRun=1', SEC)).status, 200);
  await new Promise((ok) => server.close(ok));
  const again = createOntologyService({ dataDir: data, principals: loadPrincipals(readFileSync(pfile, 'utf8')) });
  assert.equal(again.registry.getObject('Session', 's1').status, 'active');
  assert.ok(again.audit.length >= before);
  assert.doesNotThrow(() => AuditLog.open(join(data, 'audit.jsonl')));
});

test('service: a wrong-but-well-formed bearer token and an agent token on a write-only path never yield 5xx', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-wrong-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pfile = join(dir, 'principals.json');
  writeFileSync(pfile, doc(), { mode: 0o600 });
  const server = await startOntologyService({ dataDir: join(dir, 'data'), principalsFile: pfile });
  t.after(() => new Promise((ok) => server.close(ok)));
  const url = `http://127.0.0.1:${server.address().port}/ontology/tools/ontology_search`;
  const wrong = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer wrong-token-but-long-enough-0000', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(wrong.status, 401);
  const agent = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${AGENT}`, 'content-type': 'application/json' }, body: '{}' });
  assert.ok(agent.status < 500, `got ${agent.status}`);
});

test('service: non-Bearer Authorization schemes are rejected with 401', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-scheme-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pfile = join(dir, 'principals.json');
  writeFileSync(pfile, doc(), { mode: 0o600 });
  const server = await startOntologyService({ dataDir: join(dir, 'data'), principalsFile: pfile });
  t.after(() => new Promise((ok) => server.close(ok)));
  const url = `http://127.0.0.1:${server.address().port}/ontology/tools/ontology_search`;
  for (const authorization of [`Basic ${SEC}`, SEC, `Token ${SEC}`]) {
    const r = await fetch(url, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 401, authorization.split(' ')[0]);
  }
});

test('service: unknown path with a valid token is 404 with nosniff, never 5xx', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-404-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pfile = join(dir, 'principals.json');
  writeFileSync(pfile, doc(), { mode: 0o600 });
  const server = await startOntologyService({ dataDir: join(dir, 'data'), principalsFile: pfile });
  t.after(() => new Promise((ok) => server.close(ok)));
  const r = await fetch(`http://127.0.0.1:${server.address().port}/no/such/path`, { headers: { authorization: `Bearer ${SEC}` } });
  assert.ok(r.status >= 400 && r.status < 500, `got ${r.status}`);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
});

test('service: empty bearer token and whitespace-only token are rejected with 401', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pfile = join(dir, 'principals.json');
  writeFileSync(pfile, doc(), { mode: 0o600 });
  const server = await startOntologyService({ dataDir: join(dir, 'data'), principalsFile: pfile });
  t.after(() => new Promise((ok) => server.close(ok)));
  const url = `http://127.0.0.1:${server.address().port}/ontology/tools/ontology_search`;
  for (const authorization of ['Bearer ', 'Bearer    ']) {
    const r = await fetch(url, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 401, JSON.stringify(authorization));
  }
});

test('service: loadPrincipals rejects malformed entries (non-array roles, empty id, non-object entry)', () => {
  const h = sha('another-valid-token-value-0003');
  const mk = (p) => JSON.stringify({ principals: [p] });
  assert.throws(() => loadPrincipals(mk({ tokenSha256: h, id: 'u:x', roles: 'security_admin' })), Error);
  assert.throws(() => loadPrincipals(mk({ tokenSha256: h, id: '', roles: [] })), Error);
  assert.throws(() => loadPrincipals(mk(null)), Error);
  assert.throws(() => loadPrincipals(mk('str')), Error);
});

test('service: loadPrincipals rejects invalid JSON and a document without a principals array', () => {
  assert.throws(() => loadPrincipals('{not json'), Error);
  assert.throws(() => loadPrincipals(JSON.stringify({})), Error);
  assert.throws(() => loadPrincipals(JSON.stringify({ principals: 'x' })), Error);
});

test('service: uppercase hex tokenSha256 is normalized and authenticates', () => {
  const upper = JSON.stringify({ principals: [{ tokenSha256: sha(SEC).toUpperCase(), id: 'u:sec', roles: ['security_admin'] }] });
  const auth = bearerAuthenticator(loadPrincipals(upper));
  assert.equal(auth({ headers: { authorization: `Bearer ${SEC}` } }).id, 'u:sec');
  assert.equal(auth({ headers: { authorization: `Bearer ${AGENT}` } }), null);
});

test('service: server enforces slow-client limits and refuses a missing principals file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-svc-lim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pf = join(dir, 'principals.json');
  writeFileSync(pf, doc(), { mode: 0o600 });
  const server = await startOntologyService({ dataDir: join(dir, 'data'), principalsFile: pf });
  t.after(() => server.close());
  assert.equal(server.headersTimeout, 10_000);
  assert.equal(server.requestTimeout, 15_000);
  assert.equal(server.keepAliveTimeout, 5_000);
  assert.equal(server.maxConnections, 128);
  await assert.rejects(() => startOntologyService({ dataDir: join(dir, 'd2'), principalsFile: join(dir, 'missing.json') }));
});
