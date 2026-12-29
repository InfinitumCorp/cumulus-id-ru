import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, OntologyError, QueryEngine, DOMAIN_POLICY, seedDomain } from '../tools/ontology.mjs';

const admin = { id: 'u:sec', roles: ['security_admin'], attributes: {} };

test('aggregate rejects unknown metrics and malformed groupBy with OntologyError', () => {
  const r = seedDomain(new OntologyRegistry({ now: () => '2026-12-29T00:00:00.000Z' }));
  const q = new QueryEngine(r, { policy: DOMAIN_POLICY });
  assert.throws(() => q.aggregate(admin, { metric: 'no_such_metric' }), (e) => e instanceof OntologyError);
  assert.throws(() => q.aggregate(admin, { metric: 'active_sessions', groupBy: 'accountId' }), (e) => e instanceof OntologyError);
});
