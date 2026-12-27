import test from 'node:test';
import assert from 'node:assert/strict';
import { QUERY_LIMITS } from '../tools/ontology.mjs';

test('query limits: frozen, positive integers, and internally consistent', () => {
  assert.ok(Object.isFrozen(QUERY_LIMITS));
  for (const [k, v] of Object.entries(QUERY_LIMITS)) {
    assert.ok(Number.isSafeInteger(v) && v > 0, `${k} must be a positive integer`);
  }
  assert.ok(QUERY_LIMITS.searchDefault <= QUERY_LIMITS.searchMax);
  assert.ok(QUERY_LIMITS.maxDepth <= QUERY_LIMITS.maxExpansions);
  assert.throws(() => { 'use strict'; QUERY_LIMITS.maxDepth = 99; }, TypeError);
});
