import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OntologyRegistry, seedDomain, seedDomainActions, ActionEngine, DOMAIN_POLICY,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:sec', roles: ['security_admin'], attributes: { accountId: 'a9' } };

function world() {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  r.putObject('Account', { id: 'a1', identityId: 'i1', status: 'active', createdAt: T });
  return seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY }));
}

test('dry-run plan matches the changes of the subsequent committed run', () => {
  const engine = world();
  const params = { accountId: 'a1', reason: 'fraud' };
  const plan = engine.apply(admin, 'disable_account', params, { dryRun: true });
  const done = engine.apply(admin, 'disable_account', params);
  assert.equal(plan.outcome, 'planned');
  assert.equal(done.outcome, 'committed');
  assert.deepEqual(done.changes, plan.changes);
  assert.deepEqual(done.target, plan.target);
});
