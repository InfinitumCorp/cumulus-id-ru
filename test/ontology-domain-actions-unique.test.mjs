import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_ACTION_TYPES, DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('seeded action types have unique names and target registered object types', () => {
  const names = DOMAIN_ACTION_TYPES.map((a) => a.name);
  assert.equal(new Set(names).size, names.length);
  for (const n of ['revoke_session', 'grant_role', 'disable_account']) assert.ok(names.includes(n), n);
  const types = new Set(DOMAIN_OBJECT_TYPES.map((t) => t.name));
  for (const a of DOMAIN_ACTION_TYPES) assert.ok(types.has(a.objectType), `${a.name} -> ${a.objectType}`);
});
