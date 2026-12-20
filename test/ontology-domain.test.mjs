import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, OntologyError, seedDomain } from '../tools/ontology.mjs';

const seeded = () => seedDomain(new OntologyRegistry({ now: () => '2026-12-20T00:00:00.000Z' }));
const code = (c) => (e) => e instanceof OntologyError && e.code === c;

test('domain: every required type, link and metric is registered', () => {
  const r = seeded();
  for (const t of ['Identity', 'Account', 'Session', 'Device', 'Credential', 'Organization', 'Role']) assert.equal(r.getObjectType(t).version, 1, t);
  for (const l of ['Identity-has-Account', 'Account-member_of-Organization', 'Account-has-Role', 'Session-on-Device']) assert.ok(r.getLinkType(l), l);
  for (const m of ['active_sessions', 'failed_logins']) assert.ok(r.getMetric(m), m);
  // Seeding again changes nothing.
  const n = r.history.length;
  seedDomain(r);
  assert.equal(r.history.length, n);
});

test('domain: Credential is metadata only', () => {
  const r = seeded();
  const c = r.getObjectType('Credential');
  assert.ok(c.tags.includes('metadata-only'));
  assert.equal(c.metadata.secretMaterial, false);
  r.putObject('Account', { id: 'a1', identityId: 'i1', status: 'active', createdAt: '2026-12-01T00:00:00Z' });
  assert.throws(() => r.putObject('Credential', { id: 'c1', accountId: 'a1', kind: 'totp', status: 'active', createdAt: '2026-12-01T00:00:00Z', secret: 'JBSWY3DP' }), code('invalid_object'));
  assert.throws(() => r.registerObjectType({ ...c, properties: { ...c.properties, totpSecret: 'string' } }), code('secret_property'));
});

test('domain: an identity with accounts, sessions and failed logins', () => {
  const r = seeded();
  const t0 = '2026-12-20T08:00:00Z';
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: t0 });
  r.putObject('Organization', { id: 'o1', name: 'Infinitum', createdAt: t0 });
  r.putObject('Role', { id: 'admin', name: 'Administrator' });
  r.putObject('Device', { id: 'd1', kind: 'mobile', firstSeenAt: t0 });
  for (const a of ['a1', 'a2']) {
    r.putObject('Account', { id: a, identityId: 'i1', status: 'active', createdAt: t0 });
    r.link('Identity-has-Account', 'i1', a);
    r.link('Account-member_of-Organization', a, 'o1');
  }
  r.link('Account-has-Role', 'a1', 'admin');
  // An account belongs to exactly one identity.
  r.putObject('Identity', { id: 'i2', status: 'active', createdAt: t0 });
  assert.throws(() => r.link('Identity-has-Account', 'i2', 'a1'), code('cardinality'));
  const sessions = [['s1', 'a1', 'active'], ['s2', 'a1', 'revoked'], ['s3', 'a2', 'active'], ['s4', 'a2', 'active']];
  for (const [id, accountId, status] of sessions) {
    r.putObject('Session', { id, accountId, status, startedAt: t0, expiresAt: '2026-12-21T08:00:00Z' });
    r.link('Session-on-Device', id, 'd1');
  }
  // A session is on one device.
  r.putObject('Device', { id: 'd2', kind: 'desktop', firstSeenAt: t0 });
  assert.throws(() => r.link('Session-on-Device', 's1', 'd2'), code('cardinality'));
  assert.deepEqual(r.computeMetric('active_sessions'), [{ group: {}, value: 3 }]);
  assert.deepEqual(r.computeMetric('active_sessions', { groupBy: ['accountId'] }), [
    { group: { accountId: 'a1' }, value: 1 },
    { group: { accountId: 'a2' }, value: 2 },
  ]);
  const attempts = [['l1', 'a1', 'failure'], ['l2', 'a1', 'failure'], ['l3', 'a1', 'success'], ['l4', undefined, 'failure']];
  for (const [id, accountId, outcome] of attempts) r.putObject('LoginAttempt', { id, accountId, outcome, at: t0, method: 'passkey' });
  assert.deepEqual(r.computeMetric('failed_logins'), [{ group: {}, value: 3 }]);
  assert.deepEqual(r.computeMetric('failed_logins', { groupBy: ['accountId'] }), [
    { group: { accountId: 'a1' }, value: 2 },
    { group: { accountId: null }, value: 1 },
  ]);
});
