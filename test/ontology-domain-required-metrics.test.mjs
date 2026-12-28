import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_METRICS, DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('seeded metrics include active sessions and failed logins on known object types', () => {
  const names = DOMAIN_METRICS.map((m) => m.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.some((n) => /active.*session/i.test(n)), 'active sessions metric');
  assert.ok(names.some((n) => /failed.*login/i.test(n)), 'failed logins metric');
  const types = new Set(DOMAIN_OBJECT_TYPES.map((t) => t.name));
  for (const m of DOMAIN_METRICS) {
    const t = m.objectType ?? m.object_type;
    if (t) assert.ok(types.has(t), `${m.name} -> ${t}`);
  }
});
