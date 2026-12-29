import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, OntologyError, seedDomain } from '../tools/ontology.mjs';

const code = (c) => (e) => e instanceof OntologyError && e.code === c;

function chain() {
  const r = seedDomain(new OntologyRegistry());
  const L = r.lineage;
  L.addEdge({ from: 'source:a', to: 'transform:b', actor: 't' });
  L.addEdge({ from: 'transform:b', to: 'transform:c', actor: 't' });
  L.addEdge({ from: 'transform:c', to: 'object:Session', actor: 't' });
  return L;
}

test('lineage: impact maxDepth truncates the walk at the requested hop count', () => {
  const L = chain();
  const names = (res) => res.downstream.map((d) => d.node);
  assert.ok(!names(L.impact('source:a', { maxDepth: 1 })).includes('object:Session'));
  assert.ok(names(L.impact('source:a', { maxDepth: 3 })).includes('object:Session'));
});

test('lineage: out-of-range or non-integer maxDepth is rejected', () => {
  const L = chain();
  for (const bad of [0, -1, 1.5, 65, NaN, '2']) {
    assert.throws(() => L.impact('source:a', { maxDepth: bad }), code('invalid_query'));
    assert.throws(() => L.provenance('object:Session', { maxDepth: bad }), code('invalid_query'));
  }
});
