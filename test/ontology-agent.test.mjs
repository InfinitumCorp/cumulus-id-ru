import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OntologyRegistry, QueryEngine, ActionEngine, AuditLog, DOMAIN_POLICY, OntologyAgentSurface,
  createOntologyHttpHandler, statusForCode, seedDomain, seedDomainActions, seedDomainLineage,
  saveOntology, loadOntology,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const at = (h) => new Date(Date.parse(T) + h * 3600e3).toISOString();

const PRINCIPALS = {
  sec: { id: 'u:sec', roles: ['security_admin'], attributes: { accountId: 'a9' } },
  access: { id: 'u:acc', roles: ['access_admin'], attributes: { accountId: 'a3' } },
  one: { id: 'u:one', roles: ['member'], attributes: { accountId: 'a1' } },
  agent: { id: 'agent:copilot', roles: ['agent_readonly'] },
  nobody: { id: 'u:none', roles: [] },
};

function build(r) {
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  r.putObject('Identity', { id: 'i2', status: 'active', createdAt: T, displayName: 'Olga' });
  for (const [id, ident] of [['a1', 'i1'], ['a2', 'i1'], ['a3', 'i2'], ['a9', 'i2']]) {
    r.putObject('Account', { id, identityId: ident, status: 'active', createdAt: T });
    r.link('Identity-has-Account', ident, id);
  }
  r.putObject('Role', { id: 'r_ops', name: 'ops' });
  r.putObject('Device', { id: 'd1', kind: 'desktop', firstSeenAt: T });
  const sess = [['s1', 'a1', 'active', 1], ['s2', 'a1', 'active', 3], ['s3', 'a2', 'active', 2], ['s5', 'a3', 'active', 5]];
  for (const [id, acc, status, h] of sess) {
    r.putObject('Session', { id, accountId: acc, status, startedAt: at(h), expiresAt: at(48) });
    r.link('Account-has-Session', acc, id);
  }
  r.link('Session-on-Device', 's1', 'd1');
  for (const [id, acc, outcome] of [['l1', 'a1', 'failure'], ['l2', 'a1', 'failure'], ['l3', 'a3', 'failure']]) {
    r.putObject('LoginAttempt', { id, accountId: acc, at: T, outcome, method: 'passkey' });
  }
  return r;
}

function world({ onCommit } = {}) {
  let tick = 0;
  const r = build(seedDomainLineage(seedDomain(new OntologyRegistry({ now: () => new Date(Date.parse(T) + 1000 * tick++).toISOString() }))));
  const audit = new AuditLog();
  const actions = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY, audit }));
  const query = new QueryEngine(r, { policy: actions.policy });
  return { r, audit, actions, surface: new OntologyAgentSurface({ registry: r, query, actions, onCommit }) };
}

const names = (tools) => tools.map((t) => t.name);

test('agent: listTools shows only the tools a principal can use', () => {
  const { surface } = world();
  const agentTools = names(surface.listTools(PRINCIPALS.agent));
  assert.ok(agentTools.includes('ontology_search') && agentTools.includes('ontology_metric') && agentTools.includes('ontology_impact'));
  assert.ok(!agentTools.includes('ontology_action'), 'read-only agent gets no action tool');
  const memberTools = names(surface.listTools(PRINCIPALS.one));
  assert.ok(memberTools.includes('ontology_action') && memberTools.includes('ontology_search'));
  assert.ok(!memberTools.includes('ontology_metric') && !memberTools.includes('ontology_impact'));
  assert.deepEqual(names(surface.listTools(PRINCIPALS.nobody)), ['ontology_describe']);
  for (const t of surface.listTools(PRINCIPALS.sec)) {
    assert.equal(typeof t.description, 'string');
    assert.equal(t.inputSchema.type, 'object');
  }
  const action = surface.listTools(PRINCIPALS.sec).find((t) => t.name === 'ontology_action');
  assert.deepEqual(action.inputSchema.properties.action.enum, ['disable_account', 'grant_role', 'revoke_session']);
});

test('agent: describe is filtered by policy and never lists unreadable properties', () => {
  const { surface } = world();
  const a = surface.describe(PRINCIPALS.agent);
  const identity = a.objectTypes.find((o) => o.name === 'Identity');
  assert.ok(identity && !('displayName' in identity.properties), 'personal property hidden from agent');
  assert.deepEqual(a.actions, []);
  assert.equal(a.lineage, true);
  assert.ok(a.metrics.some((m) => m.name === 'failed_logins'));
  const s = surface.describe(PRINCIPALS.sec);
  assert.ok('displayName' in s.objectTypes.find((o) => o.name === 'Identity').properties);
  const revoke = s.actions.find((x) => x.name === 'revoke_session');
  assert.deepEqual(revoke.parameters.required, ['sessionId']);
  assert.equal(revoke.parameters.properties.reason.maxLength, 500);
  const acc = surface.describe(PRINCIPALS.access);
  assert.deepEqual(acc.objectTypes.map((o) => o.name), ['Account', 'Identity', 'Organization', 'Role']);
  assert.ok(acc.linkTypes.every((l) => ['Account', 'Identity', 'Organization', 'Role'].includes(l.sourceType)));
  assert.ok(!acc.linkTypes.some((l) => l.name === 'Account-has-Session'), 'links to hidden types are left out');
  assert.deepEqual(acc.actions.map((x) => x.name), ['grant_role']);
  assert.deepEqual(acc.metrics, []);
});

test('agent: callTool runs queries under the caller policy and reports errors as data', () => {
  const { surface } = world();
  const res = surface.callTool(PRINCIPALS.agent, 'ontology_search', { objectType: 'Identity' });
  assert.equal(res.ok, true);
  assert.equal(res.result.total, 2);
  assert.ok(res.result.items.every((i) => !('displayName' in i.properties)));
  const mine = surface.callTool(PRINCIPALS.one, 'ontology_search', { objectType: 'Session' });
  assert.deepEqual(mine.result.items.map((i) => i.id), ['s1', 's2']);
  assert.equal(surface.callTool(PRINCIPALS.one, 'ontology_get', { objectType: 'Session', id: 's3' }).error.code, 'not_found');
  assert.equal(surface.callTool(PRINCIPALS.agent, 'ontology_search', { objectType: 'Identity', filter: [{ property: 'displayName', op: 'eq', value: 'Ivan' }] }).error.code, 'policy_denied');
  assert.equal(surface.callTool(PRINCIPALS.agent, 'nope', {}).error.code, 'unknown_tool');
  assert.equal(surface.callTool(PRINCIPALS.agent, 'ontology_search', []).error.code, 'invalid_request');
  assert.equal(surface.callTool({ id: 'bad id' }, 'ontology_describe', {}).error.code, 'invalid_principal');
  assert.equal(surface.callTool(PRINCIPALS.one, 'ontology_metric', { metric: 'failed_logins' }).error.code, 'policy_denied');
  const tr = surface.callTool(PRINCIPALS.sec, 'ontology_traverse', { from: { objectType: 'Identity', id: 'i1' }, maxDepth: 3, targetType: 'Device' });
  assert.deepEqual(tr.result.items.map((i) => [i.id, i.depth]), [['d1', 3]]);
  const metric = surface.callTool(PRINCIPALS.agent, 'ontology_metric', { metric: 'failed_logins', groupBy: ['accountId'] });
  assert.equal(metric.ok, true);
  assert.deepEqual(metric.result.rows.map((r) => [r.group.accountId, r.value]), [['a1', 2], ['a3', 1]]);
  // Results are plain JSON copies: mutating one does not touch the registry.
  const got = surface.callTool(PRINCIPALS.sec, 'ontology_get', { objectType: 'Session', id: 's1' }).result;
  got.properties.status = 'revoked';
  assert.equal(surface.callTool(PRINCIPALS.sec, 'ontology_get', { objectType: 'Session', id: 's1' }).result.properties.status, 'active');
});

test('agent: lineage tools need lineage:read', () => {
  const { surface } = world();
  const imp = surface.callTool(PRINCIPALS.agent, 'ontology_impact', { node: 'object:LoginAttempt#outcome' });
  assert.equal(imp.ok, true);
  assert.ok(imp.result.metrics.includes('metric:failed_logins'));
  const prov = surface.callTool(PRINCIPALS.agent, 'ontology_provenance', { node: 'object:Session' });
  assert.deepEqual(prov.result.sources, ['source:postgres.cumulus_id']);
  assert.equal(surface.callTool(PRINCIPALS.one, 'ontology_impact', { node: 'object:Session' }).error.code, 'policy_denied');
  assert.equal(surface.callTool(PRINCIPALS.agent, 'ontology_impact', { node: 42 }).error.code, 'invalid_request');
  assert.equal(surface.callTool(PRINCIPALS.agent, 'ontology_impact', { node: 'object:Session', maxDepth: 0 }).error.code, 'invalid_request');
  assert.equal(surface.callTool(PRINCIPALS.agent, 'ontology_impact', { node: 'nonsense' }).error.code, 'invalid_lineage');
});

test('agent: actions through the surface keep policy, dry-run and audit semantics', () => {
  const commits = [];
  const { surface, audit, r } = world({ onCommit: (x) => commits.push(x.action) });
  // Read-only agent cannot act; the denial is not even reachable as a tool.
  assert.equal(surface.callTool(PRINCIPALS.agent, 'ontology_action', { action: 'revoke_session', parameters: { sessionId: 's1' } }).error.code, 'policy_denied');
  assert.equal(audit.length, 0);
  const dry = surface.callTool(PRINCIPALS.one, 'ontology_action', { action: 'revoke_session', parameters: { sessionId: 's1' }, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.result.outcome, 'planned');
  assert.equal(r.getObject('Session', 's1').status, 'active');
  assert.equal(audit.length, 0);
  assert.deepEqual(commits, []);
  // Member may not revoke someone else's session; the denial is audited.
  const denied = surface.callTool(PRINCIPALS.one, 'ontology_action', { action: 'revoke_session', parameters: { sessionId: 's3' } });
  assert.equal(denied.error.code, 'policy_denied');
  assert.equal(denied.error.audit.outcome, 'denied');
  assert.equal(audit.length, 1);
  const ok = surface.callTool(PRINCIPALS.one, 'ontology_action', { action: 'revoke_session', parameters: { sessionId: 's1', reason: 'lost laptop' } });
  assert.equal(ok.result.outcome, 'committed');
  assert.equal(ok.result.audit.seq, 2);
  assert.equal(r.getObject('Session', 's1').status, 'revoked');
  assert.deepEqual(commits, ['revoke_session']);
  const again = surface.callTool(PRINCIPALS.one, 'ontology_action', { action: 'revoke_session', parameters: { sessionId: 's1' } });
  assert.equal(again.error.code, 'precondition_failed');
  assert.equal(surface.callTool(PRINCIPALS.one, 'ontology_action', { action: 'revoke_session', parameters: { sessionId: 's2' }, dryRun: 'yes' }).error.code, 'invalid_request');
  assert.equal(surface.callTool(PRINCIPALS.one, 'ontology_action', { action: 'revoke_session', parameters: { sessionId: 's2', extra: 1 } }).error.code, 'invalid_parameters');
  audit.verify();
  // The search index sees the committed change.
  const active = surface.callTool(PRINCIPALS.sec, 'ontology_search', { objectType: 'Session', filter: [{ property: 'status', op: 'eq', value: 'active' }] });
  assert.deepEqual(active.result.items.map((i) => i.id), ['s2', 's3', 's5']);
  // Internal errors do not leak their message.
  const broken = world({ onCommit: () => { throw new Error('disk path /secret/x'); } }).surface;
  const res = broken.callTool(PRINCIPALS.sec, 'ontology_action', { action: 'revoke_session', parameters: { sessionId: 's5' } });
  assert.deepEqual(res, { ok: false, error: { code: 'internal_error', message: 'internal error' } });
});

test('agent: statusForCode maps error codes to HTTP statuses', () => {
  assert.equal(statusForCode('policy_denied'), 403);
  assert.equal(statusForCode('not_found'), 404);
  assert.equal(statusForCode('precondition_failed'), 409);
  assert.equal(statusForCode('invalid_query'), 400);
  assert.equal(statusForCode('query_too_large'), 422);
  assert.equal(statusForCode('unauthenticated'), 401);
  assert.equal(statusForCode('payload_too_large'), 413);
  assert.equal(statusForCode('something_else'), 500);
  assert.throws(() => createOntologyHttpHandler(world().surface, {}), TypeError);
  assert.throws(() => createOntologyHttpHandler(world().surface, { authenticate: () => null, prefix: 'x' }), TypeError);
});

// ---- HTTP integration -----------------------------------------------------

async function serve(t, surface) {
  // Test-only authentication: a fixed header names one of the fixture principals.
  const handler = createOntologyHttpHandler(surface, { authenticate: (req) => PRINCIPALS[req.headers['x-test-principal']] ?? null });
  const server = createServer(async (req, res) => {
    if (!(await handler(req, res))) { res.writeHead(404); res.end('outer'); }
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (method, path, { who, body, raw, type = 'application/json' } = {}) => {
    const headers = {};
    if (who) headers['x-test-principal'] = who;
    if (body !== undefined || raw !== undefined) headers['content-type'] = type;
    const r = await fetch(base + path, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, json, text, headers: r.headers };
  };
}

test('agent http: authentication, routing and request validation', async (t) => {
  const { surface } = world();
  const call = await serve(t, surface);
  assert.equal((await call('GET', '/ontology/tools')).status, 401);
  assert.equal((await call('GET', '/ontology/tools', { who: 'ghost' })).status, 401);
  const tools = await call('GET', '/ontology/tools', { who: 'agent' });
  assert.equal(tools.status, 200);
  assert.equal(tools.headers.get('cache-control'), 'no-store');
  assert.ok(tools.json.result.tools.some((x) => x.name === 'ontology_search'));
  assert.equal((await call('GET', '/elsewhere', { who: 'agent' })).text, 'outer');
  assert.equal((await call('GET', '/ontologyx', { who: 'agent' })).text, 'outer');
  assert.equal((await call('GET', '/ontology/nope', { who: 'agent' })).status, 404);
  const put = await call('PUT', '/ontology/search', { who: 'agent', body: {} });
  assert.equal(put.status, 405);
  assert.equal(put.headers.get('allow'), 'GET, POST');
  assert.equal((await call('POST', '/ontology/search', { who: 'agent', raw: 'objectType=Session', type: 'text/plain' })).status, 415);
  assert.equal((await call('POST', '/ontology/search', { who: 'agent', raw: '{"objectType":' })).json.error.code, 'invalid_request');
  assert.equal((await call('POST', '/ontology/search', { who: 'agent', raw: '[1]' })).status, 400);
  const big = await call('POST', '/ontology/search', { who: 'agent', body: { objectType: 'Session', pad: 'x'.repeat(70 * 1024) } });
  assert.equal(big.status, 413);
  assert.equal((await call('GET', '/ontology/objects/Session/%E0%A4%A', { who: 'sec' })).status, 400);
});

test('agent http: queries, metrics and actions end to end', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-agent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'ontology.json');
  const holder = {};
  const { surface, r, audit } = world({ onCommit: () => saveOntology(file, holder.r) });
  holder.r = r;
  const call = await serve(t, surface);

  const schema = await call('GET', '/ontology/schema', { who: 'one' });
  assert.equal(schema.status, 200);
  assert.deepEqual(schema.json.result.actions.map((a) => a.name), ['revoke_session']);

  assert.equal((await call('GET', '/ontology/objects/Session/s1', { who: 'one' })).json.result.properties.status, 'active');
  assert.equal((await call('GET', '/ontology/objects/Session/s3', { who: 'one' })).status, 404);
  assert.equal((await call('GET', '/ontology/objects/Identity/i1', { who: 'agent' })).json.result.properties.displayName, undefined);

  const search = await call('POST', '/ontology/search', { who: 'sec', body: { objectType: 'Session', orderBy: [{ property: 'startedAt', direction: 'desc' }], limit: 2 } });
  assert.deepEqual(search.json.result.items.map((i) => i.id), ['s5', 's2']);
  assert.equal((await call('POST', '/ontology/search', { who: 'sec', body: { objectType: 'Session', limit: 0 } })).status, 400);

  const viaTool = await call('POST', '/ontology/tools/ontology_neighbors', { who: 'sec', body: { from: { objectType: 'Account', id: 'a1' }, direction: 'out' } });
  assert.deepEqual(viaTool.json.result.items.map((i) => i.id).sort(), ['s1', 's2']);

  const metric = await call('POST', '/ontology/metrics/active_sessions', { who: 'agent', body: {} });
  assert.equal(metric.status, 200);
  assert.equal(metric.json.result.rows[0].value, 4);
  assert.equal((await call('POST', '/ontology/metrics/active_sessions', { who: 'one', body: {} })).status, 403);

  assert.equal((await call('POST', '/ontology/actions/revoke_session', { who: 'agent', body: { sessionId: 's1' } })).status, 403);
  const dry = await call('POST', '/ontology/actions/revoke_session?dryRun=1', { who: 'one', body: { sessionId: 's1' } });
  assert.equal(dry.status, 200);
  assert.equal(dry.json.result.outcome, 'planned');
  assert.equal(audit.length, 0);
  assert.equal(loadOntology(file), null, 'dry run does not persist');
  assert.equal((await call('POST', '/ontology/actions/revoke_session?dryRun=maybe', { who: 'one', body: { sessionId: 's1' } })).status, 400);

  const denied = await call('POST', '/ontology/actions/revoke_session', { who: 'one', body: { sessionId: 's3' } });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error.audit.outcome, 'denied');

  const done = await call('POST', '/ontology/actions/revoke_session', { who: 'one', body: { sessionId: 's1', reason: 'lost phone' } });
  assert.equal(done.status, 200);
  assert.equal(done.json.result.outcome, 'committed');
  assert.equal((await call('POST', '/ontology/actions/revoke_session', { who: 'one', body: { sessionId: 's1' } })).status, 409);
  assert.equal((await call('POST', '/ontology/actions/no_such', { who: 'sec', body: {} })).status, 404);
  assert.equal(audit.length, 4);
  audit.verify();

  // The committed change was persisted by onCommit and survives a reload.
  const reloaded = loadOntology(file);
  assert.equal(reloaded.getObject('Session', 's1').status, 'revoked');
  assert.equal(reloaded.getObject('Session', 's2').status, 'active');
});

test('agent http: unauthenticated requests learn nothing about methods or routes', async (t) => {
  const { surface } = world();
  const call = await serve(t, surface);
  for (const [m, p] of [['PUT', '/ontology/search'], ['DELETE', '/ontology/tools'], ['GET', '/ontology/nope'], ['POST', '/ontology/actions/revoke_session']]) {
    const r = await call(m, p);
    assert.equal(r.status, 401, `${m} ${p}`);
    assert.equal(r.headers.get('allow'), null);
  }
});
