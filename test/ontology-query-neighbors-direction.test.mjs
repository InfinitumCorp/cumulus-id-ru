import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, QueryEngine, DOMAIN_POLICY, seedDomain } from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:sec', roles: ['security_admin'], attributes: {} };

function world() {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  r.putObject('Account', { id: 'a1', identityId: 'i1', status: 'active', createdAt: T });
  r.link('Identity-has-Account', 'i1', 'a1');
  return new QueryEngine(r, { policy: DOMAIN_POLICY });
}

test('neighbors: direction in/out/both are consistent', () => {
  const q = world();
  const i1 = { objectType: 'Identity', id: 'i1' };
  const a1 = { objectType: 'Account', id: 'a1' };
  assert.equal(q.neighbors(admin, { from: i1, direction: 'out' }).total, 1);
  assert.equal(q.neighbors(admin, { from: i1, direction: 'in' }).total, 0);
  assert.equal(q.neighbors(admin, { from: a1, direction: 'in' }).total, 1);
  assert.equal(q.neighbors(admin, { from: a1, direction: 'out' }).total, 0);
  assert.equal(q.neighbors(admin, { from: a1, direction: 'both' }).total, 1);
});
