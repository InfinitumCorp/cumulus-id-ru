import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OntologyRegistry, seedDomain, seedDomainActions, ActionEngine, DOMAIN_POLICY,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:sec', roles: ['security_admin'], attributes: { accountId: 'a9' } };

test('actions: revoking an already revoked session is rejected without changing state', () => {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  r.putObject('Account', { id: 'a1', identityId: 'i1', status: 'active', createdAt: T });
  r.putObject('Session', { id: 's1', accountId: 'a1', status: 'active', startedAt: T, expiresAt: '2026-12-21T00:00:00.000Z' });
  r.link('Account-has-Session', 'a1', 's1');
  const engine = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY }));
  assert.equal(engine.apply(admin, 'revoke_session', { sessionId: 's1' }).outcome, 'committed');
  const state = JSON.stringify(r.exportState());
  assert.throws(() => engine.apply(admin, 'revoke_session', { sessionId: 's1' }));
  assert.equal(JSON.stringify(r.exportState()), state);
});
