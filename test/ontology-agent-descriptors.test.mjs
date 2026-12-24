import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OntologyRegistry, QueryEngine, ActionEngine, AuditLog, DOMAIN_POLICY, OntologyAgentSurface,
  seedDomain, seedDomainActions, seedDomainLineage,
} from '../tools/ontology.mjs';

test('agent tool descriptors are well-formed, uniquely named and JSON-serializable', () => {
  const r = seedDomainLineage(seedDomain(new OntologyRegistry()));
  const actions = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY, audit: new AuditLog() }));
  const query = new QueryEngine(r, { policy: actions.policy });
  const surface = new OntologyAgentSurface({ registry: r, query, actions });
  const tools = surface.listTools({ id: 'u:sec', roles: ['security_admin'] });
  assert.ok(tools.length > 0);
  const seen = new Set();
  for (const t of tools) {
    assert.match(t.name, /^ontology_[a-z_]+$/);
    assert.ok(!seen.has(t.name), `duplicate ${t.name}`);
    seen.add(t.name);
    assert.ok(t.description && t.description.length > 0, `${t.name} description`);
    assert.equal(t.inputSchema.type, 'object', `${t.name} schema type`);
    assert.deepEqual(JSON.parse(JSON.stringify(t)), t);
  }
});
