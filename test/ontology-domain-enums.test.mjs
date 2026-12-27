import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('seeded enum properties declare non-empty, unique values', () => {
  for (const t of DOMAIN_OBJECT_TYPES) {
    for (const [name, p] of Object.entries(t.properties)) {
      if (p.type !== 'enum') continue;
      assert.ok(Array.isArray(p.values) && p.values.length > 0, `${t.name}.${name} values`);
      assert.equal(new Set(p.values).size, p.values.length, `${t.name}.${name} unique`);
    }
  }
});
