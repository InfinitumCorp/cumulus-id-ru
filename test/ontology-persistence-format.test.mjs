import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry } from '../tools/ontology/registry.mjs';
import { serializeOntology, deserializeOntology } from '../tools/ontology/persistence.mjs';

test('persistence: wrong format, bad JSON and non-object documents are rejected as invalid_snapshot', () => {
  const good = JSON.parse(serializeOntology(new OntologyRegistry()));
  for (const text of ['not json', 'null', '[]', JSON.stringify({ ...good, format: 'other/9' })]) {
    assert.throws(() => deserializeOntology(text), (e) => e.code === 'invalid_snapshot', text);
  }
  assert.doesNotThrow(() => deserializeOntology(JSON.stringify(good)));
});
