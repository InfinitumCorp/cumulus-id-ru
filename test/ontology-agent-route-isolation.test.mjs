import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { OntologyRegistry, QueryEngine, ActionEngine, AuditLog, DOMAIN_POLICY, OntologyAgentSurface, createOntologyHttpHandler, seedDomain, seedDomainActions, seedDomainLineage } from '../tools/ontology.mjs';

test('agent http: unknown routes do not leak before auth; foreign paths are not claimed', async (t) => {
  const r = seedDomainLineage(seedDomain(new OntologyRegistry()));
  const audit = new AuditLog();
  const actions = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY, audit }));
  const query = new QueryEngine(r, { policy: actions.policy });
  const surface = new OntologyAgentSurface({ registry: r, query, actions, audit });
  const handler = createOntologyHttpHandler(surface, { authenticate: () => null });
  const server = createServer(async (req, res) => { if (!(await handler(req, res))) { res.writeHead(404, { 'x-unclaimed': '1' }); res.end(); } });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  const base = `http://127.0.0.1:${server.address().port}`;
  // Existing and non-existing routes under the prefix are indistinguishable when unauthenticated.
  assert.equal((await fetch(`${base}/ontology/tools`)).status, 401);
  assert.equal((await fetch(`${base}/ontology/no-such-route`)).status, 401);
  // A sibling path sharing the prefix text is not ours.
  const other = await fetch(`${base}/ontologyx/tools`);
  assert.equal(other.status, 404);
  assert.equal(other.headers.get('x-unclaimed'), '1');
});
