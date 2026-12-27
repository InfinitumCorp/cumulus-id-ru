import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';
import { PROPERTY_TYPES } from '../tools/ontology/registry.mjs';

test('every seeded property uses a supported type', () => {
  for (const t of DOMAIN_OBJECT_TYPES) {
    for (const [name, p] of Object.entries(t.properties)) {
      assert.ok(PROPERTY_TYPES.includes(p.type), `${t.name}.${name} type ${p.type}`);
    }
  }
});

test('seeded primary keys are required string properties', () => {
  for (const t of DOMAIN_OBJECT_TYPES) {
    const pk = t.properties[t.primaryKey];
    assert.equal(pk.type, 'string', `${t.name} pk type`);
    assert.equal(pk.required, true, `${t.name} pk required`);
  }
});
