import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OntologyRegistry, OntologyError, seedDomain, saveOntology, loadOntology } from '../tools/ontology.mjs';

test('persistence: oversized ontology file is refused before parsing', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'o.json');
  saveOntology(p, seedDomain(new OntologyRegistry()));
  assert.ok(loadOntology(p));
  assert.throws(() => loadOntology(p, { maxBytes: 10 }), (e) => e instanceof OntologyError && e.code === 'invalid_snapshot');
  writeFileSync(p, 'x'.repeat(100));
  assert.throws(() => loadOntology(p, { maxBytes: 50 }), (e) => e.code === 'invalid_snapshot');
});
