import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OntologyRegistry, seedDomain, seedDomainActions, ActionEngine, DOMAIN_POLICY, verifyAuditChain,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:sec', roles: ['security_admin'], attributes: { accountId: 'a9' } };

test('audit chain verification detects tampering with a copied entry', () => {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  r.putObject('Account', { id: 'a1', identityId: 'i1', status: 'active', createdAt: T });
  const engine = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY }));
  engine.apply(admin, 'disable_account', { accountId: 'a1', reason: 'fraud' });
  const list = engine.audit.entries().map((e) => JSON.parse(JSON.stringify(e)));
  assert.ok(list.length >= 1);
  const bad = list.map((e) => ({ ...e, actor: 'u:other' }));
  let ok = true;
  try { const v = verifyAuditChain(bad); ok = v === true || (v && v.ok !== false); } catch { ok = false; }
  assert.equal(ok, false);
});
