import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OntologyRegistry, seedDomain, seedDomainActions, ActionEngine, DOMAIN_POLICY,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:sec', roles: ['security_admin'], attributes: { accountId: 'a9' } };

test('actions: disabling an unknown account is rejected without changing state', () => {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  const engine = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY }));
  const state = JSON.stringify(r.exportState());
  assert.throws(() => engine.apply(admin, 'disable_account', { accountId: 'nope', reason: 'x' }));
  assert.equal(JSON.stringify(r.exportState()), state);
});
