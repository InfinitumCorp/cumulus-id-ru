import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyAuditChain } from '../tools/ontology.mjs';

const valid = (v) => v === true || (v && v.ok !== false);

test('audit chain: an empty log verifies and a non-array input is not accepted', () => {
  assert.ok(valid(verifyAuditChain([])));
  let ok;
  try { ok = valid(verifyAuditChain(null)); } catch { ok = false; }
  assert.equal(ok, false);
});
