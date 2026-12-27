import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_POLICY, DOMAIN_ACTION_TYPES, DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('seeded policy only references real actions, types and properties', () => {
  const actions = new Set(DOMAIN_ACTION_TYPES.map((a) => a.name));
  const types = new Map(DOMAIN_OBJECT_TYPES.map((t) => [t.name, t]));
  for (const [role, perms] of Object.entries(DOMAIN_POLICY.roles)) {
    for (const p of perms) {
      if (p.startsWith('action:') && p !== 'action:*') assert.ok(actions.has(p.slice(7)), `${role}: ${p}`);
    }
  }
  for (const r of [...DOMAIN_POLICY.rowRules, ...DOMAIN_POLICY.columnRules]) {
    const t = types.get(r.objectType);
    assert.ok(t, r.objectType);
    assert.ok(Object.hasOwn(t.properties, r.property), `${r.objectType}.${r.property}`);
  }
});
