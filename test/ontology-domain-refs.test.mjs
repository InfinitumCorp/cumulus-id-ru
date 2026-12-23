import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_LINK_TYPES, DOMAIN_METRICS, DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('seeded links and metrics reference registered object types and properties', () => {
  const byName = new Map(DOMAIN_OBJECT_TYPES.map((t) => [t.name, t]));
  const linkNames = DOMAIN_LINK_TYPES.map((l) => l.name);
  assert.equal(new Set(linkNames).size, linkNames.length);
  for (const l of DOMAIN_LINK_TYPES) {
    assert.ok(byName.has(l.sourceType), `${l.name} source ${l.sourceType}`);
    assert.ok(byName.has(l.targetType), `${l.name} target ${l.targetType}`);
  }
  for (const m of DOMAIN_METRICS) {
    const t = byName.get(m.objectType);
    assert.ok(t, `${m.name} -> ${m.objectType}`);
    for (const f of m.filter || []) assert.ok(f.property in t.properties, `${m.name}.${f.property}`);
  }
});
