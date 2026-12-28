import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, OntologyError, QueryEngine, DOMAIN_POLICY, seedDomain } from '../tools/ontology.mjs';

const admin = { id: 'u:sec', roles: ['security_admin'], attributes: {} };

test('aggregate rejects a repeated groupBy property', () => {
  const r = seedDomain(new OntologyRegistry({ now: () => '2026-12-28T00:00:00.000Z' }));
  const q = new QueryEngine(r, { policy: DOMAIN_POLICY });
  assert.throws(
    () => q.aggregate(admin, { metric: 'active_sessions', groupBy: ['accountId', 'accountId'] }),
    (e) => e instanceof OntologyError && e.code === 'invalid_query',
  );
  assert.equal(q.aggregate(admin, { metric: 'active_sessions', groupBy: ['accountId'] }).groupBy.length, 1);
});
