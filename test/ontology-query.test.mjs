import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OntologyRegistry, OntologyError, QueryEngine, ActionEngine, DOMAIN_POLICY, QUERY_LIMITS,
  seedDomain, seedDomainActions, saveOntology, loadOntology,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const at = (h) => new Date(Date.parse(T) + h * 3600e3).toISOString();
const code = (c) => (e) => e instanceof OntologyError && e.code === c;

const admin = { id: 'u:sec', roles: ['security_admin'], attributes: { accountId: 'a9' } };
const member1 = { id: 'u:one', roles: ['member'], attributes: { accountId: 'a1' } };
const agent = { id: 'agent:copilot', roles: ['agent_readonly'] };

function build(r) {
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  r.putObject('Identity', { id: 'i2', status: 'active', createdAt: T, displayName: 'Olga' });
  for (const [id, ident] of [['a1', 'i1'], ['a2', 'i1'], ['a3', 'i2'], ['a9', 'i2']]) {
    r.putObject('Account', { id, identityId: ident, status: 'active', createdAt: T });
    r.link('Identity-has-Account', ident, id);
  }
  r.putObject('Organization', { id: 'o1', name: 'Infinitum', createdAt: T });
  r.link('Account-member_of-Organization', 'a1', 'o1');
  r.link('Account-member_of-Organization', 'a3', 'o1');
  r.putObject('Role', { id: 'r_ops', name: 'ops' });
  r.link('Account-has-Role', 'a1', 'r_ops');
  r.putObject('Device', { id: 'd1', kind: 'desktop', firstSeenAt: T });
  r.putObject('Device', { id: 'd2', kind: 'mobile', firstSeenAt: T });
  const sess = [['s1', 'a1', 'active', 1, 'd1'], ['s2', 'a1', 'active', 3, 'd2'], ['s3', 'a2', 'active', 2, 'd1'], ['s4', 'a1', 'revoked', 0, null], ['s5', 'a3', 'active', 5, null]];
  for (const [id, acc, status, h, dev] of sess) {
    r.putObject('Session', { id, accountId: acc, status, startedAt: at(h), expiresAt: at(48) });
    r.link('Account-has-Session', acc, id);
    if (dev) r.link('Session-on-Device', id, dev);
  }
  const attempts = [['l1', 'a1', 'failure'], ['l2', 'a1', 'failure'], ['l3', 'a1', 'success'], ['l4', 'a3', 'failure']];
  for (const [id, acc, outcome] of attempts) r.putObject('LoginAttempt', { id, accountId: acc, at: T, outcome, method: 'passkey' });
  return r;
}

function world() {
  let tick = 0;
  const r = build(seedDomain(new OntologyRegistry({ now: () => new Date(Date.parse(T) + 1000 * tick++).toISOString() })));
  return { r, q: new QueryEngine(r, { policy: DOMAIN_POLICY }) };
}

const ids = (res) => res.items.map((x) => x.id);

test('query: search filters, orders, pages and redacts', () => {
  const { q } = world();
  const res = q.search(admin, { objectType: 'Session', filter: [{ property: 'status', op: 'eq', value: 'active' }], orderBy: [{ property: 'startedAt', direction: 'desc' }], limit: 2 });
  assert.equal(res.total, 4);
  assert.deepEqual(ids(res), ['s5', 's2']);
  assert.equal(res.nextOffset, 2);
  const page2 = q.search(admin, { objectType: 'Session', filter: [{ property: 'status', op: 'eq', value: 'active' }], orderBy: [{ property: 'startedAt', direction: 'desc' }], limit: 2, offset: 2 });
  assert.deepEqual(ids(page2), ['s3', 's1']);
  assert.equal(page2.nextOffset, null);
  // in + range together; default order is by primary key.
  const r2 = q.search(admin, { objectType: 'Session', filter: [{ property: 'accountId', op: 'in', value: ['a1', 'a2'] }, { property: 'startedAt', op: 'gte', value: at(1) }] });
  assert.deepEqual(ids(r2), ['s1', 's2', 's3']);
  // Personal properties are redacted for readers without read:personal.
  assert.equal(q.get(admin, 'Identity', 'i1').properties.displayName, 'Ivan');
  assert.deepEqual(Object.keys(q.get(agent, 'Identity', 'i1').properties).sort(), ['createdAt', 'id', 'status']);
  // ...and cannot be probed through a filter or ordering.
  assert.throws(() => q.search(agent, { objectType: 'Identity', filter: [{ property: 'displayName', op: 'eq', value: 'Ivan' }] }), code('policy_denied'));
  assert.throws(() => q.search(agent, { objectType: 'Identity', orderBy: ['displayName'] }), code('policy_denied'));
  assert.equal(q.search(admin, { objectType: 'Identity', filter: [{ property: 'displayName', op: 'eq', value: 'Ivan' }] }).total, 1);
});

test('query: bad queries are refused with invalid_query', () => {
  const { q } = world();
  const bad = (query) => assert.throws(() => q.search(admin, query), code('invalid_query'));
  bad({ objectType: 'Session', filter: [{ property: 'nope', op: 'eq', value: 1 }] });
  bad({ objectType: 'Session', filter: [{ property: 'status', op: 'regex', value: '.*' }] });
  bad({ objectType: 'Session', filter: [{ property: 'status', op: 'eq', value: 'gone' }] });
  bad({ objectType: 'Session', orderBy: [{ property: 'nope' }] });
  bad({ objectType: 'Session', orderBy: [{ property: 'status', direction: 'sideways' }] });
  bad({ objectType: 'Session', orderBy: 'status' });
  bad({ objectType: 'Session', limit: QUERY_LIMITS.searchMax + 1 });
  bad({ objectType: 'Session', limit: 0 });
  bad({ objectType: 'Session', offset: -1 });
  assert.throws(() => q.search(admin, { objectType: 'Nope' }), code('not_found'));
  assert.throws(() => q.search({ id: '' }, { objectType: 'Session' }), code('invalid_principal'));
});

test('query: row policy confines members to their own account; missing permission is denied', () => {
  const { q } = world();
  assert.deepEqual(ids(q.search(member1, { objectType: 'Session' })), ['s1', 's2', 's4']);
  assert.deepEqual(ids(q.search(member1, { objectType: 'Account' })), ['a1']);
  assert.deepEqual(ids(q.search(member1, { objectType: 'LoginAttempt' })), ['l1', 'l2', 'l3']);
  // A hidden row looks exactly like a missing one.
  assert.throws(() => q.get(member1, 'Session', 's3'), code('not_found'));
  assert.throws(() => q.get(member1, 'Session', 'zzz'), code('not_found'));
  assert.throws(() => q.search(member1, { objectType: 'Device' }), code('policy_denied'));
  assert.throws(() => q.search({ id: 'nobody' }, { objectType: 'Session' }), code('policy_denied'));
  assert.equal(q.search(agent, { objectType: 'Session' }).total, 5);
});

test('query: indexes follow registry writes and action commits, not dry runs', () => {
  const { r, q } = world();
  const active = () => ids(q.search(admin, { objectType: 'Session', filter: [{ property: 'status', op: 'eq', value: 'active' }] }));
  assert.deepEqual(active(), ['s1', 's2', 's3', 's5']);
  const rev = r.revision;
  r.putObject('Session', { ...r.getObject('Session', 's5'), status: 'expired' });
  assert.ok(r.revision > rev);
  assert.deepEqual(active(), ['s1', 's2', 's3']);
  const engine = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY }));
  engine.apply(admin, 'revoke_session', { sessionId: 's1' }, { dryRun: true });
  assert.deepEqual(active(), ['s1', 's2', 's3']);
  engine.apply(member1, 'revoke_session', { sessionId: 's1' });
  assert.deepEqual(active(), ['s2', 's3']);
  assert.deepEqual(ids(q.neighbors(admin, { from: { objectType: 'Device', id: 'd1' } })), ['s1', 's3']);
  r.deleteObject('Session', 's3');
  assert.deepEqual(ids(q.neighbors(admin, { from: { objectType: 'Device', id: 'd1' } })), ['s1']);
});

test('query: neighbours by link type and direction', () => {
  const { q } = world();
  const out = q.neighbors(admin, { from: { objectType: 'Account', id: 'a1' }, direction: 'out' });
  assert.deepEqual(out.items.map((x) => [x.linkType, x.id]), [
    ['Account-has-Role', 'r_ops'],
    ['Account-has-Session', 's1'], ['Account-has-Session', 's2'], ['Account-has-Session', 's4'],
    ['Account-member_of-Organization', 'o1'],
  ]);
  const inn = q.neighbors(admin, { from: { objectType: 'Account', id: 'a1' }, direction: 'in' });
  assert.deepEqual(inn.items.map((x) => [x.linkType, x.direction, x.objectType, x.id]), [['Identity-has-Account', 'in', 'Identity', 'i1']]);
  assert.deepEqual(ids(q.neighbors(admin, { from: { objectType: 'Account', id: 'a1' }, linkTypes: ['Account-has-Session'], limit: 2 })), ['s1', 's2']);
  assert.throws(() => q.neighbors(admin, { from: { objectType: 'Account', id: 'a1' }, linkTypes: ['Nope'] }), code('not_found'));
  assert.throws(() => q.neighbors(admin, { from: { objectType: 'Account', id: 'a1' }, direction: 'up' }), code('invalid_query'));
  // Members see their own sessions but not the device type or other accounts' rows.
  assert.deepEqual(ids(q.neighbors(member1, { from: { objectType: 'Account', id: 'a1' } })), ['s1', 's2', 's4']);
  assert.throws(() => q.neighbors(member1, { from: { objectType: 'Account', id: 'a2' } }), code('not_found'));
});

test('query: undirected link types are followed both ways', () => {
  const { r, q } = world();
  r.registerLinkType({ name: 'Organization-partner-Organization', sourceType: 'Organization', targetType: 'Organization', directional: false });
  r.putObject('Organization', { id: 'o2', name: 'Partner', createdAt: T });
  r.link('Organization-partner-Organization', 'o1', 'o2');
  assert.deepEqual(ids(q.neighbors(admin, { from: { objectType: 'Organization', id: 'o2' }, direction: 'out', linkTypes: ['Organization-partner-Organization'] })), ['o1']);
});

test('query: multi-hop traversal with depth limits and target types', () => {
  const { q } = world();
  const from = { objectType: 'Identity', id: 'i1' };
  const one = q.traverse(admin, { from, maxDepth: 1, direction: 'out' });
  assert.deepEqual(one.items.map((x) => [x.depth, x.id]), [[1, 'a1'], [1, 'a2']]);
  const two = q.traverse(admin, { from, maxDepth: 2, direction: 'out', targetType: 'Session' });
  assert.deepEqual(two.items.map((x) => [x.depth, x.id]), [[2, 's1'], [2, 's2'], [2, 's4'], [2, 's3']]);
  assert.deepEqual(two.items[3].path.map((s) => [s.linkType, s.id]), [['Identity-has-Account', 'a2'], ['Account-has-Session', 's3']]);
  // Each object once, at its shortest depth: d1 is reached from s1 at depth 3.
  const three = q.traverse(admin, { from, maxDepth: 3, direction: 'out', targetType: 'Device' });
  assert.deepEqual(three.items.map((x) => [x.depth, x.id]), [[3, 'd1'], [3, 'd2']]);
  // Following links both ways reaches the other identity's accounts through the shared org.
  const both = q.traverse(admin, { from, maxDepth: 4, targetType: 'Account' });
  assert.deepEqual(both.items.map((x) => [x.depth, x.id]), [[1, 'a1'], [1, 'a2'], [3, 'a3']]);
  const capped = q.traverse(admin, { from, maxDepth: 4, limit: 2 });
  assert.equal(capped.items.length, 2);
  assert.equal(capped.truncated, true);
  assert.throws(() => q.traverse(admin, { from, maxDepth: QUERY_LIMITS.maxDepth + 1 }), code('invalid_query'));
  assert.throws(() => q.traverse(admin, { from, maxDepth: 0 }), code('invalid_query'));
  assert.throws(() => q.traverse(admin, { from: { objectType: 'Identity', id: 'nope' } }), code('not_found'));
  // A member cannot start from (or pass through) types and rows it may not read.
  assert.throws(() => q.traverse(member1, { from }), code('policy_denied'));
  const mine = q.traverse(member1, { from: { objectType: 'Account', id: 'a1' }, maxDepth: 3 });
  assert.deepEqual(mine.items.map((x) => x.id), ['s1', 's2', 's4']);
});

test('query: simple paths between two objects, shortest first', () => {
  const { q } = world();
  const from = { objectType: 'Session', id: 's1' };
  const to = { objectType: 'Session', id: 's3' };
  const res = q.paths(admin, { from, to, maxDepth: 4 });
  assert.deepEqual(res.paths.map((p) => [p.length, p.steps.map((s) => s.id).join('>')]), [
    [2, 'd1>s3'],
    [4, 'a1>i1>a2>s3'],
  ]);
  assert.deepEqual(q.paths(admin, { from, to, maxDepth: 2 }).paths.length, 1);
  assert.deepEqual(q.paths(admin, { from, to, maxDepth: 4, limit: 1 }).paths.length, 1);
  assert.deepEqual(q.paths(admin, { from, to, maxDepth: 4, linkTypes: ['Session-on-Device'] }).paths.map((p) => p.length), [2]);
  // Directed: nothing leaves a Session towards another Session.
  assert.deepEqual(q.paths(admin, { from, to, direction: 'out' }).paths, []);
  // Every path is simple (no object twice).
  for (const p of q.paths(admin, { from: { objectType: 'Identity', id: 'i1' }, to: { objectType: 'Organization', id: 'o1' }, maxDepth: 6 }).paths) {
    const seen = p.steps.map((s) => `${s.objectType}:${s.id}`);
    assert.equal(new Set(seen).size, seen.length);
  }
  assert.throws(() => q.paths(admin, { from, to: { objectType: 'Session', id: 'nope' } }), code('not_found'));
  assert.throws(() => q.paths(admin, { from, to, limit: QUERY_LIMITS.pathsMax + 1 }), code('invalid_query'));
});

test('query: governed metric aggregation with group-by and row policy', () => {
  const { q } = world();
  const total = q.aggregate(agent, { metric: 'active_sessions' });
  assert.deepEqual(total.rows, [{ group: {}, value: 4 }]);
  assert.equal(total.unit, 'sessions');
  assert.deepEqual(q.aggregate(agent, { metric: 'active_sessions', groupBy: ['accountId'] }).rows, [
    { group: { accountId: 'a1' }, value: 2 }, { group: { accountId: 'a2' }, value: 1 }, { group: { accountId: 'a3' }, value: 1 },
  ]);
  assert.deepEqual(q.aggregate(admin, { metric: 'failed_logins', groupBy: ['accountId'], filter: [{ property: 'method', op: 'eq', value: 'passkey' }] }).rows, [
    { group: { accountId: 'a1' }, value: 2 }, { group: { accountId: 'a3' }, value: 1 },
  ]);
  // Filters narrow, never widen, the canonical definition.
  assert.deepEqual(q.aggregate(admin, { metric: 'active_sessions', filter: [{ property: 'status', op: 'eq', value: 'revoked' }] }).rows, [{ group: {}, value: 0 }]);
  assert.throws(() => q.aggregate(member1, { metric: 'active_sessions' }), code('policy_denied'));
  assert.throws(() => q.aggregate(agent, { metric: 'nope' }), code('not_found'));
  assert.throws(() => q.aggregate(agent, { metric: 'active_sessions', groupBy: ['nope'] }), code('invalid_query'));
  // A member granted the metric still only counts rows it can see.
  const policy = { ...DOMAIN_POLICY, roles: { ...DOMAIN_POLICY.roles, member: [...DOMAIN_POLICY.roles.member, 'metric:active_sessions'] } };
  const { r } = world();
  const qm = new QueryEngine(r, { policy });
  assert.deepEqual(qm.aggregate(member1, { metric: 'active_sessions' }).rows, [{ group: {}, value: 2 }]);
});

test('query: results are identical after a persistence round-trip', () => {
  const { r, q } = world();
  const dir = mkdtempSync(join(tmpdir(), 'onto-query-'));
  try {
    const file = join(dir, 'ontology.json');
    saveOntology(file, r);
    const q2 = new QueryEngine(loadOntology(file), { policy: DOMAIN_POLICY });
    const probes = [
      (x) => x.search(admin, { objectType: 'Session', orderBy: [{ property: 'startedAt', direction: 'desc' }] }),
      (x) => x.traverse(admin, { from: { objectType: 'Identity', id: 'i1' }, maxDepth: 3 }),
      (x) => x.paths(admin, { from: { objectType: 'Session', id: 's1' }, to: { objectType: 'Session', id: 's3' } }),
      (x) => x.aggregate(agent, { metric: 'failed_logins', groupBy: ['accountId'] }),
      (x) => x.neighbors(member1, { from: { objectType: 'Account', id: 'a1' } }),
    ];
    for (const p of probes) assert.deepEqual(p(q2), p(q));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('query: an undone unlink restores the edge through the registry', () => {
  const { r } = world();
  const policy = { ...DOMAIN_POLICY, roles: { ...DOMAIN_POLICY.roles, root: ['*'] } };
  const engine = seedDomainActions(new ActionEngine(r, { policy }));
  engine.registerActionType({
    name: 'drop_role', objectType: 'Account', targetParam: 'accountId',
    parameters: { accountId: { type: 'objectRef', objectType: 'Account', required: true }, roleId: { type: 'objectRef', objectType: 'Role', required: true } },
    edits: [{ op: 'unlink', linkType: 'Account-has-Role', source: 'target', target: { param: 'roleId' } }],
  });
  const before = r.listLinks('Account-has-Role');
  const res = engine.apply({ id: 'root', roles: ['root'] }, 'drop_role', { accountId: 'a1', roleId: 'r_ops' }, { dryRun: true });
  assert.equal(res.outcome, 'planned');
  assert.deepEqual(r.listLinks('Account-has-Role'), before);
  assert.throws(() => r.restoreLink('Account-has-Role', before[0]), code('duplicate_link'));
});
