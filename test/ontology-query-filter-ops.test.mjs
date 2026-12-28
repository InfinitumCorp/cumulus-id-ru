import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, OntologyError, QueryEngine, DOMAIN_POLICY, seedDomain } from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:sec', roles: ['security_admin'], attributes: {} };

function world() {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  r.putObject('Device', { id: 'd1', kind: 'desktop', firstSeenAt: '2026-12-01T00:00:00.000Z' });
  r.putObject('Device', { id: 'd2', kind: 'mobile', firstSeenAt: '2026-12-10T00:00:00.000Z' });
  r.putObject('Device', { id: 'd3', kind: 'mobile', firstSeenAt: '2026-12-15T00:00:00.000Z' });
  return new QueryEngine(r, { policy: DOMAIN_POLICY });
}
const ids = (q, filter) => q.search(admin, { objectType: 'Device', filter }).items.map((x) => x.id);

test('search filter ops: ne, gt, lte select exactly the expected devices', () => {
  const q = world();
  assert.deepEqual(ids(q, [{ property: 'kind', op: 'ne', value: 'mobile' }]), ['d1']);
  assert.deepEqual(ids(q, [{ property: 'firstSeenAt', op: 'gt', value: '2026-12-10T00:00:00.000Z' }]), ['d3']);
  assert.deepEqual(ids(q, [{ property: 'firstSeenAt', op: 'lte', value: '2026-12-10T00:00:00.000Z' }]), ['d1', 'd2']);
});

test('search filter ops: clauses combine with AND and unknown ops are rejected', () => {
  const q = world();
  assert.deepEqual(ids(q, [
    { property: 'kind', op: 'eq', value: 'mobile' },
    { property: 'firstSeenAt', op: 'gt', value: '2026-12-10T00:00:00.000Z' },
  ]), ['d3']);
  assert.throws(
    () => q.search(admin, { objectType: 'Device', filter: [{ property: 'kind', op: 'like', value: 'p' }] }),
    (e) => e instanceof OntologyError,
  );
});
