import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, OntologyError, QueryEngine, DOMAIN_POLICY, QUERY_LIMITS, seedDomain } from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:sec', roles: ['security_admin'], attributes: {} };
const code = (c) => (e) => e instanceof OntologyError && e.code === c;

function world() {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  for (const id of ['a1', 'a2', 'a3']) {
    r.putObject('Account', { id, identityId: 'i1', status: 'active', createdAt: T });
    r.link('Identity-has-Account', 'i1', id);
  }
  return new QueryEngine(r, { policy: DOMAIN_POLICY });
}

test('neighbors: limit caps items but total reports every edge', () => {
  const q = world();
  const from = { objectType: 'Identity', id: 'i1' };
  const all = q.neighbors(admin, { from, direction: 'out' });
  assert.equal(all.total, 3);
  assert.equal(all.items.length, 3);
  const capped = q.neighbors(admin, { from, direction: 'out', limit: 2 });
  assert.equal(capped.total, 3);
  assert.deepEqual(capped.items.map((x) => x.id), all.items.slice(0, 2).map((x) => x.id));
});

test('neighbors: limit bounds are enforced', () => {
  const q = world();
  const from = { objectType: 'Identity', id: 'i1' };
  assert.throws(() => q.neighbors(admin, { from, limit: 0 }), code('invalid_query'));
  assert.throws(() => q.neighbors(admin, { from, limit: QUERY_LIMITS.neighborsMax + 1 }), code('invalid_query'));
});
