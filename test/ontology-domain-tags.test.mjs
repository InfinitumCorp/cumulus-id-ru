import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('every seeded object type has at least one domain: tag and unique tags', () => {
  for (const t of DOMAIN_OBJECT_TYPES) {
    assert.ok(Array.isArray(t.tags) && t.tags.some((x) => x.startsWith('domain:')), `${t.name} has a domain: tag`);
    assert.equal(new Set(t.tags).size, t.tags.length, `${t.name} tags unique`);
  }
});
