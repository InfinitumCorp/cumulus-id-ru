import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_METRICS, DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('seeded metrics have unit, description and filter properties that exist on their object type', () => {
  for (const m of DOMAIN_METRICS) {
    assert.ok(m.unit && m.description, `${m.name} needs unit and description`);
    const t = DOMAIN_OBJECT_TYPES.find((o) => o.name === m.objectType);
    assert.ok(t, `${m.name} references unknown type ${m.objectType}`);
    for (const f of m.filter || []) assert.ok(f.property in t.properties, `${m.name} filters unknown property ${f.property}`);
  }
});
