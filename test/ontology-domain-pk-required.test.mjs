import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('seeded primary keys are declared string properties and required', () => {
  for (const t of DOMAIN_OBJECT_TYPES) {
    const pk = t.properties[t.primaryKey];
    assert.ok(pk, `${t.name} pk declared`);
    assert.equal(pk.type, 'string', `${t.name} pk type`);
    assert.equal(pk.required, true, `${t.name} pk required`);
  }
});
