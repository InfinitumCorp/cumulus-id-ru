import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, OntologyError, QueryEngine, DOMAIN_POLICY, QUERY_LIMITS, seedDomain } from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:sec', roles: ['security_admin'], attributes: {} };
const code = (c) => (e) => e instanceof OntologyError && e.code === c;

function world(n) {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  for (let i = 0; i < n; i++) r.putObject('Device', { id: `d${String(i).padStart(3, '0')}`, kind: 'desktop', firstSeenAt: T });
  return new QueryEngine(r, { policy: DOMAIN_POLICY });
}

test('search paging: walking nextOffset yields every hit once, in order', () => {
  const q = world(7);
  const seen = [];
  let offset = 0;
  for (let guard = 0; guard < 10; guard++) {
    const res = q.search(admin, { objectType: 'Device', limit: 3, offset });
    assert.equal(res.total, 7);
    seen.push(...res.items.map((x) => x.id));
    if (res.nextOffset === null) break;
    offset = res.nextOffset;
  }
  assert.deepEqual(seen, Array.from({ length: 7 }, (_, i) => `d${String(i).padStart(3, '0')}`));
});

test('search paging: offset past the end is empty; limit bounds are enforced', () => {
  const q = world(2);
  const past = q.search(admin, { objectType: 'Device', offset: 50 });
  assert.deepEqual(past.items, []);
  assert.equal(past.nextOffset, null);
  assert.throws(() => q.search(admin, { objectType: 'Device', limit: 0 }), code('invalid_query'));
  assert.throws(() => q.search(admin, { objectType: 'Device', limit: QUERY_LIMITS.searchMax + 1 }), code('invalid_query'));
  assert.throws(() => q.search(admin, { objectType: 'Device', offset: -1 }), code('invalid_query'));
});
