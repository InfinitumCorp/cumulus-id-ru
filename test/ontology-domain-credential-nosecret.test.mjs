import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('Credential type declares no secret-material property names', () => {
  const t = DOMAIN_OBJECT_TYPES.find((x) => x.name === 'Credential');
  assert.ok(t);
  for (const k of Object.keys(t.properties)) {
    assert.doesNotMatch(k, /secret|password|token|private|hash|seed|key(?!id)/i, `suspicious property ${k}`);
  }
});
