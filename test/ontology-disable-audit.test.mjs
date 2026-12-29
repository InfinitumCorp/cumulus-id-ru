import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OntologyRegistry, seedDomain, seedDomainActions, ActionEngine, DOMAIN_POLICY, verifyAuditChain,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:sec', roles: ['security_admin'], attributes: { accountId: 'a9' } };

test('committed disable_account appends exactly one audit entry and the chain verifies', () => {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  r.putObject('Account', { id: 'a1', identityId: 'i1', status: 'active', createdAt: T });
  const engine = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY }));
  assert.equal(engine.audit.length, 0);
  engine.apply(admin, 'disable_account', { accountId: 'a1', reason: 'x' });
  assert.equal(engine.audit.length, 1);
  const v = verifyAuditChain(engine.audit.entries().map((e) => JSON.parse(JSON.stringify(e))));
  assert.ok(v === true || (v && v.ok !== false));
});
