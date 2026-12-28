import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPrincipals } from '../tools/ontology/service.mjs';

const H = 'a'.repeat(64);
test('principals file rejects raw token fields instead of ignoring them', () => {
  for (const k of ['token', 'password', 'secret']) {
    const doc = JSON.stringify({ principals: [{ tokenSha256: H, id: 'agent:x', roles: [], [k]: 'plaintext-value-1234567' }] });
    assert.throws(() => loadPrincipals(doc), /unknown principal field/);
  }
});
test('principals file still accepts the documented fields', () => {
  const m = loadPrincipals(JSON.stringify({ principals: [{ tokenSha256: H, id: 'agent:x', roles: ['agent_readonly'], attributes: {} }] }));
  assert.equal(m.size, 1);
});
