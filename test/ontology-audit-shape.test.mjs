import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyAuditChain, AUDIT_GENESIS } from '../tools/ontology/actions.mjs';
import { OntologyError } from '../tools/ontology/registry.mjs';

const invalid = (e) => e instanceof OntologyError && e.code === 'invalid_audit';

test('verifyAuditChain: empty chain is valid and reports genesis head', () => {
  assert.deepEqual(verifyAuditChain([]), { length: 0, head: AUDIT_GENESIS });
});

test('verifyAuditChain rejects non-object entries and unknown keys', () => {
  assert.throws(() => verifyAuditChain([null]), invalid);
  assert.throws(() => verifyAuditChain(['x']), invalid);
  assert.throws(() => verifyAuditChain([{ seq: 1, extra: true }]), invalid);
});
