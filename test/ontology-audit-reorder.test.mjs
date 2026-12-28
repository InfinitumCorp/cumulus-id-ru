import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OntologyRegistry, seedDomain, seedDomainActions, ActionEngine, DOMAIN_POLICY, verifyAuditChain,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const admin = { id: 'u:sec', roles: ['security_admin'], attributes: { accountId: 'a9' } };

function build() {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  for (const id of ['a1', 'a2', 'a3']) r.putObject('Account', { id, identityId: 'i1', status: 'active', createdAt: T });
  const engine = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY }));
  for (const accountId of ['a1', 'a2', 'a3']) engine.apply(admin, 'disable_account', { accountId, reason: 'fraud' });
  return engine.audit.entries().map((e) => JSON.parse(JSON.stringify(e)));
}
const valid = (v) => v === true || (v && v.ok !== false);

test('audit chain verifies untouched, but rejects removed or reordered entries', () => {
  const list = build();
  assert.ok(list.length >= 3);
  assert.ok(valid(verifyAuditChain(list)));
  const removed = [list[0], ...list.slice(2)];
  const swapped = [list[1], list[0], ...list.slice(2)];
  for (const bad of [removed, swapped]) {
    let ok;
    try { ok = valid(verifyAuditChain(bad)); } catch { ok = false; }
    assert.equal(ok, false);
  }
});
