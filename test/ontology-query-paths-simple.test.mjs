import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OntologyRegistry, QueryEngine, DOMAIN_POLICY, seedDomain,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:sec', roles: ['security_admin'], attributes: {} };

// Cyclic undirected graph: i1 -> a1, a2 -> o1 ; i1 reaches o1 via two routes.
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

test('paths: cyclic graph yields only simple paths, shortest first, no duplicates', () => {
  const q = world();
  const res = q.paths(admin, {
    from: { objectType: 'Identity', id: 'i1' },
    to: { objectType: 'Organization', id: 'o1' },
    direction: 'both', maxDepth: 6,
  });
  assert.equal(res.paths.length, 2, 'two distinct routes via a1 and a2');
  const seen = new Set();
  let prev = 0;
  for (const p of res.paths) {
    assert.ok(p.length >= prev, 'shortest first');
    prev = p.length;
    const nodes = ['Identity:i1', ...p.steps.map((s) => `${s.objectType}:${s.id}`)];
    assert.equal(new Set(nodes).size, nodes.length, 'no repeated object on a path');
    assert.equal(nodes.at(-1), 'Organization:o1');
    seen.add(nodes.join('>'));
  }
  assert.equal(seen.size, 2);
});
