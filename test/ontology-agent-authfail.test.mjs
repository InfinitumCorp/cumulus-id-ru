import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { OntologyRegistry, QueryEngine, ActionEngine, AuditLog, DOMAIN_POLICY, OntologyAgentSurface, createOntologyHttpHandler, seedDomain, seedDomainActions, seedDomainLineage } from '../tools/ontology.mjs';

function surfaceOf() {
  const r = seedDomainLineage(seedDomain(new OntologyRegistry()));
  const audit = new AuditLog();
  const actions = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY, audit }));
  const query = new QueryEngine(r, { policy: actions.policy });
  return new OntologyAgentSurface({ registry: r, query, actions, audit });
}

test('agent http: a throwing authenticate fails closed with 401 and no detail leak', async (t) => {
  const handler = createOntologyHttpHandler(surfaceOf(), { authenticate: () => { throw new Error('secret-db-password'); } });
  const server = createServer(async (req, res) => { if (!(await handler(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const [m, p] of [['GET', '/ontology/tools'], ['GET', '/ontology/schema'], ['POST', '/ontology/search']]) {
    const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: m === 'POST' ? '{}' : undefined });
    const text = await r.text();
    assert.equal(r.status, 401);
    assert.ok(!text.includes('secret-db-password'));
  }
});
