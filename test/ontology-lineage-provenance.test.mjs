import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, seedDomain } from '../tools/ontology.mjs';

function chain() {
  const r = seedDomain(new OntologyRegistry());
  const L = r.lineage;
  L.addEdge({ from: 'source:a', to: 'transform:b', actor: 't' });
  L.addEdge({ from: 'transform:b', to: 'object:Session', actor: 't' });
  return L;
}

test('lineage: provenance walks upstream to the source roots', () => {
  const p = chain().provenance('object:Session');
  assert.ok(p.upstream.some((x) => x.node === 'transform:b'));
  assert.ok(p.sources.includes('source:a'));
});

test('lineage: provenance maxDepth 1 stops before the source', () => {
  const p = chain().provenance('object:Session', { maxDepth: 1 });
  assert.ok(!p.sources.includes('source:a'));
});
