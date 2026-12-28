import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('seeded object type and property names are safe identifiers', () => {
  const ident = /^[A-Za-z][A-Za-z0-9_]*$/;
  for (const t of DOMAIN_OBJECT_TYPES) {
    assert.match(t.name, ident, `bad type name ${t.name}`);
    for (const k of Object.keys(t.properties)) {
      assert.match(k, ident, `bad property name ${t.name}.${k}`);
      assert.notEqual(k, '__proto__');
    }
  }
});
