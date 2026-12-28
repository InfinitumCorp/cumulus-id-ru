import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, QueryEngine, DOMAIN_POLICY, seedDomain, OntologyError } from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:sec', roles: ['security_admin'], attributes: {} };

function world() {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  for (const id of ['a1', 'a2']) {
    r.putObject('Account', { id, identityId: 'i1', status: 'active', createdAt: T });
    r.link('Identity-has-Account', 'i1', id);
  }
  r.putObject('Organization', { id: 'o1', name: 'Infinitum', createdAt: T });
  r.link('Account-member_of-Organization', 'a1', 'o1');
  r.link('Account-member_of-Organization', 'a2', 'o1');
  return new QueryEngine(r, { policy: DOMAIN_POLICY });
}
const base = { from: { objectType: 'Identity', id: 'i1' }, to: { objectType: 'Organization', id: 'o1' }, direction: 'both' };

test('paths: limit caps the number of returned paths', () => {
  const res = world().paths(admin, { ...base, limit: 1 });
  assert.equal(res.paths.length, 1);
});

test('paths: maxDepth below the shortest route returns no paths', () => {
  const res = world().paths(admin, { ...base, maxDepth: 1 });
  assert.equal(res.paths.length, 0);
  assert.equal(res.maxDepth, 1);
});

test('paths: out-of-range maxDepth and limit are rejected', () => {
  const q = world();
  for (const bad of [{ maxDepth: 0 }, { maxDepth: 7 }, { maxDepth: 1.5 }, { limit: 0 }, { limit: 101 }]) {
    assert.throws(() => q.paths(admin, { ...base, ...bad }), (e) => e instanceof OntologyError && e.code === 'invalid_query');
  }
});
