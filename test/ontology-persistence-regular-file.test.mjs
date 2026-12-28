import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OntologyError, loadOntology } from '../tools/ontology.mjs';

test('persistence: loading a directory (non-regular file) is refused, missing file still returns null', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => loadOntology(dir), (e) => e instanceof OntologyError && e.code === 'invalid_snapshot');
  assert.equal(loadOntology(join(dir, 'missing.json')), null);
});
