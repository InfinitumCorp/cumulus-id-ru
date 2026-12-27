import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OntologyRegistry, OntologyError, seedDomain, seedDomainActions, ActionEngine, DOMAIN_POLICY,
  DOMAIN_OBJECT_TYPES, saveOntology, loadOntology, serializeOntology,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const code = (c) => (e) => e instanceof OntologyError && e.code === c;

function fresh() {
  let tick = 0;
  return seedDomain(new OntologyRegistry({ now: () => new Date(Date.parse(T) + 1000 * tick++).toISOString() }));
}

function world() {
  const r = fresh();
  const engine = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY }));
  return { r, engine };
}

const rel = (L, node, dir = 'out') => (dir === 'out' ? L.outgoing(node) : L.incoming(node)).map((x) => [x.node, x.relation]);

test('action lineage: derived live from action definitions (no engine, no action edges)', () => {
  const r = fresh();
  assert.deepEqual(r.lineage.outgoing('action:revoke_session'), []);
  assert.deepEqual(r.lineage.impact('object:Session#status').consumers, []);
  assert.throws(() => r.lineage.attachActions({}), code('invalid_lineage'));
  assert.throws(() => r.lineage.attachActions(null), code('invalid_lineage'));
});

test('action lineage: inputs, outputs, links and referenced types come from the definition', () => {
  const { r } = world();
  const L = r.lineage;
  // revoke_session reads+sets Session.status (an input) and only writes Session.revokedAt (an output).
  assert.deepEqual(rel(L, 'action:revoke_session', 'out'), [['object:Session#revokedAt', 'writes']]);
  assert.deepEqual(rel(L, 'action:revoke_session', 'in'), [
    ['object:Session', 'targets'],
    ['object:Session#status', 'reads_writes'],
  ]);
  // disable_account: precondition on Account.status, cascades into Session.status and Session.revokedAt.
  assert.deepEqual(rel(L, 'action:disable_account', 'out'), [['object:Session#revokedAt', 'writes']]);
  assert.deepEqual(rel(L, 'action:disable_account', 'in'), [
    ['object:Account', 'targets'],
    ['link:Account-has-Session', 'uses'],
    ['object:Account#status', 'reads_writes'],
    ['object:Session#status', 'reads_writes'],
  ]);
  // grant_role: a precondition on Account.status, a required Role reference and a link edit.
  assert.deepEqual(rel(L, 'action:grant_role', 'out'), []);
  assert.deepEqual(rel(L, 'action:grant_role', 'in'), [
    ['object:Account', 'targets'],
    ['object:Role', 'references'],
    ['link:Account-has-Role', 'uses'],
    ['object:Account#status', 'reads'],
  ]);
  // The same edges seen from the data side: a written field is downstream of the action.
  assert.deepEqual(rel(L, 'object:Session#revokedAt', 'in').filter(([n]) => n.startsWith('action:')), [
    ['action:disable_account', 'writes'],
    ['action:revoke_session', 'writes'],
  ]);
  assert.deepEqual(rel(L, 'object:Session#revokedAt').filter(([n]) => n.startsWith('action:')), []);
  assert.deepEqual(rel(L, 'link:Account-has-Role').filter(([n]) => n.startsWith('action:')), [
    ['action:grant_role', 'uses'],
  ]);
  assert.deepEqual(rel(L, 'object:Role').filter(([n]) => n.startsWith('action:')), [
    ['action:grant_role', 'references'],
  ]);
});

test('action lineage: impact reaches every action that depends on a field, link or type', () => {
  const { r } = world();
  const L = r.lineage;
  assert.deepEqual(L.impact('object:Session#status').consumers, ['action:disable_account', 'action:revoke_session']);
  // A written-only field is downstream of the action, so its own impact has no action consumers.
  assert.deepEqual(L.impact('object:Session#revokedAt').consumers, []);
  assert.deepEqual(L.provenance('object:Session#revokedAt').upstream.filter((x) => x.kind === 'action').map((x) => x.node), ['action:disable_account', 'action:revoke_session']);
  assert.deepEqual(L.impact('object:Account#status').consumers, ['action:disable_account', 'action:grant_role']);
  assert.deepEqual(L.impact('link:Account-has-Role').consumers, ['action:grant_role']);
  assert.deepEqual(L.impact('object:Role').consumers, ['action:grant_role']);
  // Object level reaches the actions through its fields as well as through 'targets'.
  assert.ok(L.impact('object:Session').consumers.includes('action:revoke_session'));
  assert.ok(L.impact('object:Session').consumers.includes('action:disable_account'));
  // Provenance of an action shows what it depends on.
  assert.deepEqual(L.provenance('action:grant_role').upstream.map((x) => [x.node, x.depth]), [
    ['link:Account-has-Role', 1],
    ['object:Account', 1],
    ['object:Account#status', 1],
    ['object:Role', 1],
  ]);
  // An explicit downstream consumer composes with the derived write edge.
  L.addEdge({ from: 'object:Session#revokedAt', to: 'consumer:audit.stream', actor: 'admin' });
  const imp = L.impact('action:revoke_session');
  assert.deepEqual(imp.downstream.map((x) => [x.node, x.depth]), [
    ['object:Session#revokedAt', 1],
    ['consumer:audit.stream', 2],
  ]);
  assert.deepEqual(imp.consumers, ['consumer:audit.stream']);
});

test('action lineage: a field the action both reads and writes is an input, never a loop', () => {
  const { r } = world();
  const L = r.lineage;
  assert.ok(!L.outgoing('action:revoke_session').some((x) => x.node === 'object:Session#status'));
  assert.ok(!L.impact('action:revoke_session').downstream.some((x) => x.node === 'object:Session#status'));
  // Reading the written field back: revokedAt <- revoke_session <- status.
  const prov = L.provenance('object:Session#revokedAt');
  assert.deepEqual(prov.upstream.filter((x) => x.depth === 1).map((x) => x.node), ['action:disable_account', 'action:revoke_session']);
  assert.ok(prov.upstream.some((x) => x.node === 'object:Session#status' && x.depth === 2));
  // The derived graph adds no cycle to explicit edge checks.
  L.addEdge({ from: 'object:Session#status', to: 'transform:report', actor: 'etl' });
  L.addEdge({ from: 'object:Session#revokedAt', to: 'transform:cleanup', actor: 'etl' });
  L.addEdge({ from: 'transform:cleanup', to: 'object:Session#lastSeenAt', actor: 'etl' });
  assert.equal(L.listEdges().length, 3);
});

test('action lineage: follows a changed action definition without touching edges', () => {
  const { r, engine } = world();
  const L = r.lineage;
  assert.deepEqual(L.impact('object:Session#lastSeenAt').consumers, []);
  assert.deepEqual(L.impact('object:Session#expiresAt').consumers, []);

  const touch = {
    name: 'touch_session', objectType: 'Session', targetParam: 'sessionId',
    parameters: { sessionId: { type: 'objectRef', objectType: 'Session', required: true } },
    preconditions: [{ property: 'status', op: 'eq', value: 'active' }],
    edits: [{ op: 'set', property: 'lastSeenAt', value: { now: true } }],
  };
  const v1 = engine.registerActionType(touch);
  assert.equal(v1.version, 1);
  // status is an input of touch_session; lastSeenAt is its output.
  assert.ok(L.impact('object:Session#status').consumers.includes('action:touch_session'));
  assert.deepEqual(L.impact('action:touch_session').downstream.map((x) => [x.node, x.relation]), [['object:Session#lastSeenAt', 'writes']]);
  assert.deepEqual(L.impact('object:Session#lastSeenAt').consumers, []);
  assert.ok(L.provenance('object:Session#lastSeenAt').upstream.some((x) => x.node === 'action:touch_session' && x.depth === 1));

  // Same action, different precondition: the old dependency disappears, the new one appears.
  const v2 = engine.registerActionType({ ...touch, preconditions: [{ property: 'expiresAt', op: 'exists' }] });
  assert.equal(v2.version, 2);
  assert.deepEqual(L.impact('object:Session#status').consumers, ['action:disable_account', 'action:revoke_session']);
  assert.deepEqual(L.impact('object:Session#expiresAt').consumers, ['action:touch_session']);
  assert.deepEqual(L.impact('action:touch_session').downstream.map((x) => x.node), ['object:Session#lastSeenAt']);
  // Nothing was recorded as an explicit edge by the derivation.
  assert.equal(L.listEdges().length, 0);
});

test('action lineage: a property used by an action cannot be dropped from its type', () => {
  const { r } = world();
  const session = DOMAIN_OBJECT_TYPES.find((t) => t.name === 'Session');
  const account = DOMAIN_OBJECT_TYPES.find((t) => t.name === 'Account');
  for (const [def, prop] of [[session, 'status'], [session, 'revokedAt'], [account, 'status']]) {
    const { [prop]: _gone, ...rest } = def.properties;
    assert.throws(() => r.registerObjectType({ ...def, properties: rest }), code('incompatible_change'), `${def.name}.${prop}`);
  }
  // An unused property can still be dropped.
  const { lastSeenAt, ...rest } = session.properties;
  assert.equal(r.registerObjectType({ ...session, properties: rest }).version, 2);
});

test('action lineage: derived edges survive a persistence round trip', () => {
  const { r, engine } = world();
  r.lineage.addEdge({ from: 'object:Session#revokedAt', to: 'consumer:audit.stream', actor: 'admin' });
  const before = r.lineage.impact('action:revoke_session');
  const dir = mkdtempSync(join(tmpdir(), 'onto-alin-'));
  try {
    const file = join(dir, 'ontology.json');
    saveOntology(file, r);
    const back = loadOntology(file);
    assert.deepEqual(back.lineage.exportState(), r.lineage.exportState());
    // Only explicit edges are stored; a fresh engine on the loaded registry derives the same lineage.
    assert.deepEqual(back.lineage.impact('action:revoke_session').downstream, []);
    assert.deepEqual(back.lineage.impact('object:Session#revokedAt').consumers, ['consumer:audit.stream']);
    seedDomainActions(new ActionEngine(back, { policy: DOMAIN_POLICY }));
    assert.deepEqual(back.lineage.impact('action:revoke_session'), before);
    assert.equal(serializeOntology(back), serializeOntology(r));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('action lineage: an explicit edge to an action coexists with the derived one', () => {
  const { r } = world();
  const L = r.lineage;
  const e = L.addEdge({ from: 'object:Account#status', to: 'action:disable_account', actor: 'admin' });
  assert.equal(e.actor, 'admin');
  assert.throws(() => L.addEdge({ from: 'object:Account#status', to: 'action:disable_account' }), code('duplicate_lineage'));
  const imp = L.impact('object:Account#status');
  assert.equal(imp.downstream.filter((x) => x.node === 'action:disable_account').length, 1);
  assert.equal(imp.consumers.filter((x) => x === 'action:disable_account').length, 1);
  // Detaching the engine removes the derived edges but keeps the explicit one.
  const detach = L.attachActions(r.lineage.actionSources.values().next().value);
  detach();
  assert.deepEqual(L.impact('object:Account#status').consumers, ['action:disable_account']);
  assert.deepEqual(L.impact('object:Session#status').consumers, []);
});
