import test from 'node:test';
import assert from 'node:assert/strict';
import * as d from '../tools/ontology/domain.mjs';

test('seeded link names are unique and follow Source-verb-Target naming', () => {
  const links = d.DOMAIN_LINK_TYPES;
  assert.ok(Array.isArray(links) && links.length >= 4);
  const names = links.map((l) => l.name);
  assert.equal(new Set(names).size, names.length);
  for (const l of links) {
    assert.ok(l.name.startsWith(`${l.sourceType}-`), `${l.name} starts with source`);
    assert.ok(l.name.endsWith(`-${l.targetType}`), `${l.name} ends with target`);
  }
});
