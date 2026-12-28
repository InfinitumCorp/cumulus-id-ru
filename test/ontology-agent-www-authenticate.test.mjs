import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { OntologyRegistry, QueryEngine, ActionEngine, AuditLog, DOMAIN_POLICY, OntologyAgentSurface, createOntologyHttpHandler, seedDomain, seedDomainActions, seedDomainLineage } from '../tools/ontology.mjs';

test('agent http: 401 carries a WWW-Authenticate Bearer challenge', async (t) => {
  const r = seedDomainLineage(seedDomain(new OntologyRegistry()));
  const audit = new AuditLog();
  const actions = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY, audit }));
  const query = new QueryEngine(r, { policy: actions.policy });
  const surface = new OntologyAgentSurface({ registry: r, query, actions, audit });
  const handler = createOntologyHttpHandler(surface, { authenticate: () => null });
  const server = createServer(async (req, res) => { if (!(await handler(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/ontology/tools`);
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate'), /^Bearer\b/);
});
