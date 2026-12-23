import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('seeded object types are not pre-deprecated and have no duplicate property names with differing case', () => {
  for (const t of DOMAIN_OBJECT_TYPES) {
    assert.equal(t.deprecated, undefined, `${t.name} must not be seeded deprecated`);
    const keys = Object.keys(t.properties);
    const lower = keys.map((k) => k.toLowerCase());
    assert.equal(new Set(lower).size, keys.length, `${t.name} has case-colliding properties`);
  }
});
