import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('seeded object type names are unique and property names unique per type', () => {
  const names = DOMAIN_OBJECT_TYPES.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const t of DOMAIN_OBJECT_TYPES) {
    const props = Array.isArray(t.properties) ? t.properties.map((p) => p.name) : Object.keys(t.properties || {});
    assert.equal(new Set(props).size, props.length, t.name);
  }
});
