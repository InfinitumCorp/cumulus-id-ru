import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('every seeded object type has a required primary key property and unique name', () => {
  const names = DOMAIN_OBJECT_TYPES.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const t of DOMAIN_OBJECT_TYPES) {
    const pk = t.properties[t.primaryKey];
    assert.ok(pk, `${t.name} primary key ${t.primaryKey} is a property`);
    assert.equal(pk.required, true, `${t.name} primary key required`);
  }
});
