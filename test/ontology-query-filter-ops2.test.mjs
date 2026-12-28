import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, QueryEngine, DOMAIN_POLICY, seedDomain } from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:sec', roles: ['security_admin'], attributes: {} };

function world() {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  r.putObject('Device', { id: 'd1', kind: 'desktop', firstSeenAt: '2026-12-01T00:00:00.000Z' });
  r.putObject('Device', { id: 'd2', kind: 'mobile', firstSeenAt: '2026-12-10T00:00:00.000Z' });
  r.putObject('Device', { id: 'd3', kind: 'mobile', firstSeenAt: '2026-12-15T00:00:00.000Z' });
  return new QueryEngine(r, { policy: DOMAIN_POLICY });
}
const ids = (q, filter) => q.search(admin, { objectType: 'Device', filter }).items.map((x) => x.id).sort();

test('search filter ops: in, gte, lt and exists', () => {
  const q = world();
  assert.deepEqual(ids(q, [{ property: 'kind', op: 'in', value: ['desktop', 'tablet'] }]), ['d1']);
  assert.deepEqual(ids(q, [{ property: 'firstSeenAt', op: 'gte', value: '2026-12-10T00:00:00.000Z' }]), ['d2', 'd3']);
  assert.deepEqual(ids(q, [{ property: 'firstSeenAt', op: 'lt', value: '2026-12-10T00:00:00.000Z' }]), ['d1']);
  assert.deepEqual(ids(q, [{ property: 'kind', op: 'exists' }]), ['d1', 'd2', 'd3']);
});
