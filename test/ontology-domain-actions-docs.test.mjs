import test from 'node:test';
import assert from 'node:assert/strict';
import * as d from '../tools/ontology/domain.mjs';

test('seeded link types and metrics are documented-ish and named uniquely', () => {
  const links = d.DOMAIN_LINK_TYPES.map((l) => l.name);
  assert.equal(new Set(links).size, links.length);
  const metrics = d.DOMAIN_METRICS.map((m) => m.name);
  assert.equal(new Set(metrics).size, metrics.length);
  for (const m of d.DOMAIN_METRICS) assert.ok(m.name && m.name.length > 0);
});
