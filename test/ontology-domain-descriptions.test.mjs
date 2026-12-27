import test from 'node:test';
import assert from 'node:assert/strict';
import * as d from '../tools/ontology/domain.mjs';

test('seeded object types are documented and have unique names', () => {
  const names = d.DOMAIN_OBJECT_TYPES.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const t of d.DOMAIN_OBJECT_TYPES) {
    assert.ok(typeof t.description === 'string' && t.description.length > 0, `${t.name} has description`);
    assert.ok(t.properties[t.primaryKey], `${t.name} primary key is a declared property`);
  }
});
