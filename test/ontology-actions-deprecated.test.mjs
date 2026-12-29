import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, seedDomain, ActionEngine, DOMAIN_POLICY } from '../tools/ontology.mjs';

const T = '2026-12-28T00:00:00.000Z';

test('action types cannot be registered on a deprecated object type', () => {
  const r = seedDomain(new OntologyRegistry({ now: () => T }));
  r.registerObjectType({ name: 'Legacy', primaryKey: 'id', properties: { id: { type: 'string', required: true } } });
  r.deprecateObjectType('Legacy', 'replaced by Device');
  const engine = new ActionEngine(r, { policy: DOMAIN_POLICY });
  assert.throws(
    () => engine.registerActionType({
      name: 'touch_legacy', objectType: 'Legacy', targetParam: 'target',
      parameters: { target: { type: 'objectRef', objectType: 'Legacy', required: true } },
      effects: [],
    }),
    (e) => e.code === 'deprecated',
  );
});
