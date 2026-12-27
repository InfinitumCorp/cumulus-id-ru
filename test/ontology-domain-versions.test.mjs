import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('seeded object types with a schema version use a positive integer', () => {
  for (const t of DOMAIN_OBJECT_TYPES) {
    if (t.version !== undefined) {
      assert.ok(Number.isInteger(t.version) && t.version >= 1, `${t.name} version`);
    }
  }
});
