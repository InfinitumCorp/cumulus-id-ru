import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, seedDomain, serializeOntology, deserializeOntology } from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';

test('seeded registry serialization is deterministic and round-trips byte-for-byte', () => {
  const mk = () => { const r = new OntologyRegistry({ now: () => T }); seedDomain(r); return r; };
  const a = serializeOntology(mk());
  assert.equal(a, serializeOntology(mk()));
  const back = deserializeOntology(a, { now: () => T });
  assert.equal(serializeOntology(back), a);
});
