import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OntologyRegistry, seedDomain, seedDomainActions, ActionEngine, DOMAIN_POLICY,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:acc', roles: ['access_admin'], attributes: { accountId: 'a9' } };

function build() {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  r.putObject('Account', { id: 'a1', identityId: 'i1', status: 'active', createdAt: T });
  r.putObject('Role', { id: 'r1', name: 'auditor' });
  const engine = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY }));
  return { r, engine };
}

test('committed grant_role is not a dry-run plan', () => {
  const { engine } = build();
  const plan = engine.apply(admin, 'grant_role', { accountId: 'a1', roleId: 'r1' }, { dryRun: true });
  const res = engine.apply(admin, 'grant_role', { accountId: 'a1', roleId: 'r1' });
  assert.equal(plan.outcome, 'planned');
  assert.notEqual(res.outcome, 'planned');
});
