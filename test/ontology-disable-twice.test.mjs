import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OntologyRegistry, seedDomain, seedDomainActions, ActionEngine, DOMAIN_POLICY,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:sec', roles: ['security_admin'], attributes: { accountId: 'a9' } };

test('actions: disabling an already disabled account is rejected without changing state', () => {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  r.putObject('Account', { id: 'a1', identityId: 'i1', status: 'active', createdAt: T });
  const engine = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY }));
  assert.equal(engine.apply(admin, 'disable_account', { accountId: 'a1', reason: 'x' }).outcome, 'committed');
  const state = JSON.stringify(r.exportState());
  assert.throws(() => engine.apply(admin, 'disable_account', { accountId: 'a1', reason: 'x' }));
  assert.equal(JSON.stringify(r.exportState()), state);
});
