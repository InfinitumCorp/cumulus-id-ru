import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_OBJECT_TYPES, DOMAIN_LINK_TYPES } from '../tools/ontology/domain.mjs';

test('seeded link types use known endpoints and valid cardinality', () => {
  const names = new Set(DOMAIN_OBJECT_TYPES.map((t) => t.name));
  const ok = ['one-to-one', 'one-to-many', 'many-to-one', 'many-to-many'];
  for (const l of DOMAIN_LINK_TYPES) {
    assert.ok(names.has(l.sourceType), `${l.name} source`);
    assert.ok(names.has(l.targetType), `${l.name} target`);
    assert.ok(ok.includes(l.cardinality), `${l.name} cardinality`);
  }
});
