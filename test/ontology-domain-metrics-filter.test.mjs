import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_OBJECT_TYPES, DOMAIN_METRICS } from '../tools/ontology/domain.mjs';

test('seeded metrics filter only on declared properties and have unique names', () => {
  const names = DOMAIN_METRICS.map((m) => m.name);
  assert.equal(new Set(names).size, names.length);
  for (const m of DOMAIN_METRICS) {
    const t = DOMAIN_OBJECT_TYPES.find((o) => o.name === m.objectType);
    assert.ok(t, `${m.name} object type exists`);
    for (const f of m.filter || []) {
      assert.ok(t.properties[f.property], `${m.name} filters on declared property ${f.property}`);
    }
  }
});
