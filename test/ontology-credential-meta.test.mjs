import test from 'node:test';
import assert from 'node:assert/strict';
import { DOMAIN_OBJECT_TYPES } from '../tools/ontology/domain.mjs';

test('Credential object type holds metadata only, no secret material fields', () => {
  const cred = DOMAIN_OBJECT_TYPES.find((t) => t.name === 'Credential');
  assert.ok(cred, 'Credential type seeded');
  const props = Object.keys(cred.properties || {});
  assert.ok(props.length > 0);
  for (const p of props) assert.doesNotMatch(p, /secret|password|private|token|hash|key(?!Id)/i, p);
});
