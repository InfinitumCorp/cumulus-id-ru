import test from 'node:test';
import assert from 'node:assert/strict';
import { permissionCovers } from '../tools/ontology/actions.mjs';

test('permissionCovers: exact, wildcard and prefix grants', () => {
  assert.equal(permissionCovers('session:revoke', 'session:revoke'), true);
  assert.equal(permissionCovers('*', 'anything:at:all'), true);
  assert.equal(permissionCovers('session:*', 'session:revoke'), true);
});

test('permissionCovers: does not leak across prefixes or narrower grants', () => {
  assert.equal(permissionCovers('session:*', 'sessions:revoke'), false);
  assert.equal(permissionCovers('session:revoke', 'session:*'), false);
  assert.equal(permissionCovers('session:revoke', 'session:grant'), false);
  assert.equal(permissionCovers('account:*', 'session:revoke'), false);
});
