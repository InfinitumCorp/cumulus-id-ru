import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OntologyRegistry, OntologyError, seedDomain, seedDomainLineage, DOMAIN_OBJECT_TYPES,
  saveOntology, loadOntology, serializeOntology, deserializeOntology, parseNode,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const code = (c) => (e) => e instanceof OntologyError && e.code === c;

function fresh() {
  let tick = 0;
  return seedDomain(new OntologyRegistry({ now: () => new Date(Date.parse(T) + 1000 * tick++).toISOString() }));
}

// A small field-level pipeline used by several tests:
// pg.sessions#state -> transform:normalise_status#status -> Session.status
// Session (whole object) -> consumer:agent.security ; active_sessions -> consumer:dashboard.ops
function pipeline() {
  const r = fresh();
  const L = r.lineage;
  L.addEdge({ from: 'source:pg.sessions#state', to: 'transform:normalise_status#status', actor: 'etl' });
  L.addEdge({ from: 'transform:normalise_status#status', to: 'object:Session#status', actor: 'etl' });
  L.addEdge({ from: 'source:pg.sessions#ends', to: 'object:Session#expiresAt', actor: 'etl' });
  L.addEdge({ from: 'object:Session', to: 'consumer:agent.security', actor: 'admin' });
  L.addEdge({ from: 'metric:active_sessions', to: 'consumer:dashboard.ops', actor: 'admin' });
  L.addEdge({ from: 'object:Account#status', to: 'action:disable_account', actor: 'admin' });
  return r;
}

test('lineage: node names are parsed and ontology nodes must exist', () => {
  assert.deepEqual(parseNode('object:Session#status'), { kind: 'object', name: 'Session', field: 'status', parent: 'object:Session' });
  assert.throws(() => parseNode('table:x'), code('invalid_lineage'));
  assert.throws(() => parseNode('metric:a#b'), code('invalid_lineage'));
  const L = fresh().lineage;
  assert.throws(() => L.addEdge({ from: 'source:x', to: 'object:Nope' }), code('invalid_lineage'));
  assert.throws(() => L.addEdge({ from: 'source:x', to: 'object:Session#nope' }), code('invalid_lineage'));
  assert.throws(() => L.addEdge({ from: 'metric:nope', to: 'consumer:x' }), code('invalid_lineage'));
  assert.throws(() => L.addEdge({ from: 'source:x', to: 'object:Session', actor: 'bad actor' }), code('invalid_lineage'));
});

test('lineage: direction rules, duplicates and derived-only inputs', () => {
  const L = fresh().lineage;
  const e = L.addEdge({ from: 'source:x', to: 'object:Session', actor: 'etl', description: 'nightly' });
  assert.match(e.at, /^2026-12-20T00:00:\d\d\.000Z$/); // audit timestamp from the registry clock
  assert.deepEqual([e.actor, e.description], ['etl', 'nightly']);
  assert.ok(Object.isFrozen(e));
  assert.throws(() => L.addEdge({ from: 'source:x', to: 'object:Session' }), code('duplicate_lineage'));
  assert.throws(() => L.addEdge({ from: 'object:Session', to: 'source:y' }), code('invalid_lineage'));
  assert.throws(() => L.addEdge({ from: 'consumer:a', to: 'object:Session' }), code('invalid_lineage'));
  assert.throws(() => L.addEdge({ from: 'object:Session#status', to: 'metric:active_sessions' }), code('invalid_lineage'));
  assert.throws(() => L.addEdge({ from: 'object:Session', to: 'link:Session-on-Device' }), code('invalid_lineage'));
  assert.throws(() => L.addEdge({ from: 'object:Session', to: 'object:Session' }), code('invalid_lineage'));
  assert.throws(() => L.addEdge({ from: 'object:Session#status', to: 'object:Session' }), code('invalid_lineage'));
});

test('lineage: cycles are refused, including through fields and derived metric edges', () => {
  const L = fresh().lineage;
  L.addEdge({ from: 'object:Session', to: 'transform:t1' });
  L.addEdge({ from: 'transform:t1', to: 'object:Account' });
  assert.throws(() => L.addEdge({ from: 'object:Account', to: 'object:Session' }), code('lineage_cycle'));
  assert.throws(() => L.addEdge({ from: 'object:Account#status', to: 'object:Session#status' }), code('lineage_cycle'));
  assert.throws(() => L.addEdge({ from: 'transform:t1', to: 'object:Session#lastSeenAt' }), code('lineage_cycle'));
  // Through a derived edge: Session.status -> active_sessions -> t2 -> Session
  L.addEdge({ from: 'metric:active_sessions', to: 'transform:t2' });
  assert.throws(() => L.addEdge({ from: 'transform:t2', to: 'object:Session#status' }), code('lineage_cycle'));
  // revokedAt does not feed active_sessions, so this is not a cycle.
  L.addEdge({ from: 'transform:t2', to: 'object:Session#revokedAt' });
  // A field feeding a sibling field of another object is fine.
  L.addEdge({ from: 'object:Identity#status', to: 'object:Device#userAgentFamily' });
});

test('lineage: field-level impact analysis reaches metrics and consumers', () => {
  const L = pipeline().lineage;
  const imp = L.impact('source:pg.sessions#state');
  assert.deepEqual(imp.downstream.map((x) => [x.node, x.depth]), [
    ['transform:normalise_status#status', 1],
    ['object:Session#status', 2],
    ['consumer:agent.security', 3],
    ['metric:active_sessions', 3],
    ['consumer:dashboard.ops', 4],
  ]);
  assert.deepEqual(imp.consumers, ['consumer:agent.security', 'consumer:dashboard.ops']);
  assert.deepEqual(imp.metrics, ['metric:active_sessions']);
  assert.deepEqual(imp.downstream.at(-1).path, [
    'source:pg.sessions#state', 'transform:normalise_status#status', 'object:Session#status', 'metric:active_sessions', 'consumer:dashboard.ops',
  ]);
  // expiresAt is read by the security agent (whole object) but no metric uses it.
  const exp = L.impact('object:Session#expiresAt');
  assert.deepEqual(exp.consumers, ['consumer:agent.security']);
  assert.deepEqual(exp.metrics, []);
  // A field-level source change reaches only what depends on that column.
  assert.deepEqual(L.impact('source:pg.sessions#ends').metrics, []);
  // The whole table reaches both columns' dependants.
  assert.deepEqual(L.impact('source:pg.sessions').metrics, ['metric:active_sessions']);
});

test('lineage: object-level impact covers all properties, metrics and link types', () => {
  const r = pipeline();
  const imp = r.lineage.impact('object:Session');
  for (const p of Object.keys(r.getObjectType('Session').properties)) assert.ok(imp.downstream.some((x) => x.node === `object:Session#${p}`), p);
  assert.deepEqual(imp.links, ['link:Account-has-Session', 'link:Session-on-Device']);
  assert.deepEqual(imp.metrics, ['metric:active_sessions']);
  assert.deepEqual(r.lineage.impact('object:Account#status').consumers, ['action:disable_account']);
  assert.deepEqual(r.lineage.impact('object:Session', { maxDepth: 1 }).consumers, ['consumer:agent.security']);
  assert.throws(() => r.lineage.impact('object:Session', { maxDepth: 0 }), code('invalid_query'));
});

test('lineage: provenance walks back to sources, including derived metric inputs', () => {
  const L = pipeline().lineage;
  const p = L.provenance('consumer:dashboard.ops');
  // Conservative: the metric counts Session rows, and an object's upstream includes its fields' sources.
  assert.deepEqual(p.sources.sort(), ['source:pg.sessions#ends', 'source:pg.sessions#state']);
  assert.ok(p.upstream.some((x) => x.node === 'object:Session' && x.relation === 'rows_of'));
  assert.deepEqual(L.provenance('object:Session').sources.sort(), ['source:pg.sessions#ends', 'source:pg.sessions#state']);
  assert.deepEqual(L.provenance('link:Session-on-Device').upstream.map((x) => x.node).slice(0, 2), ['object:Device', 'object:Session']);
});

test('lineage: derived edges follow the metric definition when it changes', () => {
  const r = fresh();
  assert.deepEqual(r.lineage.impact('object:Session#revokedAt').metrics, []);
  r.registerMetric({ name: 'revoked_sessions', objectType: 'Session', aggregation: 'count', filter: [{ property: 'revokedAt', op: 'exists' }] });
  assert.deepEqual(r.lineage.impact('object:Session#revokedAt').metrics, ['metric:revoked_sessions']);
});

test('lineage: referenced properties cannot be dropped from their object type', () => {
  const r = fresh();
  r.lineage.addEdge({ from: 'source:x#ua', to: 'object:Device#userAgentFamily' });
  const def = DOMAIN_OBJECT_TYPES.find((t) => t.name === 'Device');
  const { userAgentFamily, ...props } = def.properties;
  assert.throws(() => r.registerObjectType({ ...def, properties: props }), code('incompatible_change'));
  r.lineage.removeEdge({ from: 'source:x#ua', to: 'object:Device#userAgentFamily', actor: 'admin' });
  assert.equal(r.registerObjectType({ ...def, properties: props }).version, 2);
  // Metrics guard their properties the same way.
  const s = DOMAIN_OBJECT_TYPES.find((t) => t.name === 'Session');
  const { status, ...rest } = s.properties;
  assert.throws(() => r.registerObjectType({ ...s, properties: rest }), code('incompatible_change'));
  assert.deepEqual(r.lineage.log.map((l) => l.op), ['add', 'remove']);
  assert.throws(() => r.lineage.removeEdge({ from: 'source:x#ua', to: 'object:Device#userAgentFamily' }), code('not_found'));
});

test('lineage: domain seed links every object type to the app database', () => {
  const r = seedDomainLineage(fresh());
  seedDomainLineage(r); // idempotent
  assert.equal(r.lineage.listEdges().length, DOMAIN_OBJECT_TYPES.length);
  assert.deepEqual(r.lineage.provenance('metric:failed_logins').sources, ['source:postgres.cumulus_id']);
  assert.deepEqual(r.lineage.impact('source:postgres.cumulus_id').metrics, ['metric:active_sessions', 'metric:failed_logins']);
});

test('lineage: persisted with the registry, re-validated on load', () => {
  const r = pipeline();
  r.lineage.removeEdge({ from: 'object:Account#status', to: 'action:disable_account', actor: 'admin' });
  const dir = mkdtempSync(join(tmpdir(), 'onto-lin-'));
  try {
    const file = join(dir, 'ontology.json');
    saveOntology(file, r);
    const back = loadOntology(file);
    assert.deepEqual(back.lineage.exportState(), r.lineage.exportState());
    assert.deepEqual(back.lineage.impact('source:pg.sessions#state'), r.lineage.impact('source:pg.sessions#state'));
    assert.equal(serializeOntology(back), serializeOntology(r));
  } finally { rmSync(dir, { recursive: true, force: true }); }

  // Snapshots from before lineage existed still load (empty graph).
  const state = r.exportState();
  delete state.lineage;
  assert.equal(OntologyRegistry.fromState(state).lineage.listEdges().length, 0);

  // A re-digested snapshot with a cyclic or dangling edge is refused.
  const redigest = (mutate) => {
    const doc = JSON.parse(serializeOntology(r));
    mutate(doc.state);
    return JSON.stringify({ format: doc.format, sha256: '', state: doc.state });
  };
  for (const mutate of [
    (s) => s.lineage.edges.push({ from: 'object:Session#status', to: 'source:pg.sessions#state', actor: 'x', at: T }),
    (s) => s.lineage.edges.push({ from: 'source:a', to: 'object:Ghost', actor: 'x', at: T }),
    (s) => { s.lineage.edges[0].at = 'yesterday'; },
    (s) => { s.lineage.log[0].op = 'rewrite'; },
  ]) {
    const text = redigest(mutate);
    const doc = JSON.parse(text);
    assert.throws(() => OntologyRegistry.fromState(doc.state), code('invalid_snapshot'));
    assert.throws(() => deserializeOntology(text), code('invalid_snapshot'));
  }
});

test('lineage: a snapshot whose log names a malformed node is refused', () => {
  const r = pipeline();
  const state = JSON.parse(JSON.stringify(r.exportState()));
  state.lineage.log[0].from = 'not a node';
  assert.throws(() => OntologyRegistry.fromState(state), code('invalid_snapshot'));
  state.lineage.log[0].from = 42;
  assert.throws(() => OntologyRegistry.fromState(state), code('invalid_snapshot'));
  // an array coerces to a valid node string under RegExp.test; it must still be refused
  state.lineage.log[0].from = [r.lineage.log[0].from];
  assert.throws(() => OntologyRegistry.fromState(state), /bad log entry/);
  state.lineage.log[0].from = r.lineage.log[0].from;
  state.lineage.log[0].to = [r.lineage.log[0].to];
  assert.throws(() => OntologyRegistry.fromState(state), /bad log entry/);
});

test('lineage: a snapshot with malformed log entries or shape is refused', () => {
  const r = pipeline();
  const fresh = () => JSON.parse(JSON.stringify(r.exportState()));
  for (const mutate of [
    (s) => { s.lineage.log[0].actor = 'bad actor!'; },
    (s) => { s.lineage.log[0].actor = 7; },
    (s) => { s.lineage.log[0].at = 'yesterday'; },
    (s) => { s.lineage.log[0].extra = true; },
    (s) => { s.lineage.log[0] = null; },
    (s) => { s.lineage.log = {}; },
    (s) => { s.lineage.edges = 'x'; },
    (s) => { s.lineage.edges[0].bogus = 1; },
    (s) => { delete s.lineage.edges[0].actor; },
    (s) => { s.lineage.edges[0].actor = null; },
    (s) => { s.lineage.edges[0].from = [s.lineage.edges[0].from]; },
    (s) => { s.lineage.edges[0].to = [s.lineage.edges[0].to]; },
    (s) => { s.lineage.edges[0].from = 42; },
    (s) => { s.lineage.edges[0].description = 5; },
    (s) => { s.lineage.edges[0].description = ['x']; },
  ]) {
    const state = fresh();
    mutate(state);
    assert.throws(() => OntologyRegistry.fromState(state), code('invalid_snapshot'));
  }
});

test('lineage: maxDepth must be an integer within 1..64 for impact and provenance', () => {
  const r = pipeline();
  for (const maxDepth of [65, 1.5, NaN, Infinity, '3', null]) {
    assert.throws(() => r.lineage.impact('object:Session', { maxDepth }), code('invalid_query'), `impact ${String(maxDepth)}`);
    assert.throws(() => r.lineage.provenance('object:Session', { maxDepth }), code('invalid_query'), `provenance ${String(maxDepth)}`);
  }
  assert.doesNotThrow(() => r.lineage.impact('object:Session', { maxDepth: 64 }));
  assert.doesNotThrow(() => r.lineage.provenance('object:Session', { maxDepth: 1 }));
});

test('lineage: a snapshot whose log does not replay to its edges is refused', () => {
  const r = pipeline();
  const base = JSON.parse(JSON.stringify(r.exportState()));
  const dropped = JSON.parse(JSON.stringify(base));
  dropped.lineage.log.pop(); // an edge with no log entry
  assert.throws(() => OntologyRegistry.fromState(dropped), code('invalid_snapshot'));
  const phantom = JSON.parse(JSON.stringify(base));
  phantom.lineage.log.push({ ...phantom.lineage.log[0], op: 'remove' }); // removes a live edge the snapshot still lists
  assert.throws(() => OntologyRegistry.fromState(phantom), code('invalid_snapshot'));
  const dup = JSON.parse(JSON.stringify(base));
  dup.lineage.log.push({ ...dup.lineage.log[0] }); // adds the same edge twice
  assert.throws(() => OntologyRegistry.fromState(dup), code('invalid_snapshot'));
});

test('lineage: a snapshot whose log disagrees with an edge actor or timestamp is refused', () => {
  const base = JSON.parse(JSON.stringify(pipeline().exportState()));
  assert.doesNotThrow(() => OntologyRegistry.fromState(JSON.parse(JSON.stringify(base))));
  const actor = JSON.parse(JSON.stringify(base));
  actor.lineage.log[0].actor = 'someone-else';
  assert.throws(() => OntologyRegistry.fromState(actor), code('invalid_snapshot'));
  const at = JSON.parse(JSON.stringify(base));
  at.lineage.log[0].at = '2020-01-01T00:00:00.000Z';
  assert.throws(() => OntologyRegistry.fromState(at), code('invalid_snapshot'));
});

test('lineage: removeEdge refuses a bad actor without touching the edge or the log', () => {
  const r = pipeline();
  const edge = { from: 'object:Account#status', to: 'action:disable_account' };
  const before = r.lineage.log.length;
  for (const actor of ['', 'bad actor', 7, null, 'x'.repeat(129)]) {
    assert.throws(() => r.lineage.removeEdge({ ...edge, actor }), code('invalid_lineage'), `actor ${String(actor)}`);
  }
  assert.equal(r.lineage.log.length, before);
  assert.ok(r.lineage.listEdges().some((e) => e.from === edge.from && e.to === edge.to));
  r.lineage.removeEdge({ ...edge, actor: 'admin' });
  const last = r.lineage.log.at(-1);
  assert.deepEqual([last.op, last.from, last.to, last.actor], ['remove', edge.from, edge.to, 'admin']);
  assert.equal(r.lineage.log.length, before + 1);
});

test('lineage: an add/remove/re-add history survives serialize and deserialize', () => {
  const r = fresh();
  const L = r.lineage;
  const e = { from: 'source:pg.sessions#state', to: 'object:Session#status' };
  L.addEdge({ ...e, actor: 'etl' });
  L.removeEdge({ ...e, actor: 'admin' });
  const again = L.addEdge({ ...e, actor: 'etl2' });
  assert.deepEqual(L.log.map((l) => l.op), ['add', 'remove', 'add']);
  const back = deserializeOntology(serializeOntology(r));
  assert.deepEqual(back.lineage.log, L.log);
  assert.deepEqual(back.lineage.listEdges(), [again]);
  // the re-added edge's actor/timestamp must come from the latest add, not the first
  assert.equal(back.lineage.listEdges()[0].actor, 'etl2');
});

test('lineage: removeEdge of an unknown or malformed edge is not_found and leaves the log alone', () => {
  const r = fresh();
  r.lineage.addEdge({ from: 'source:pg.sessions#state', to: 'object:Session#status', actor: 'etl' });
  const before = r.lineage.log.length;
  for (const edge of [
    { from: 'source:pg.sessions#state', to: 'object:Session#ends' },
    { from: 7, to: null },
    { from: undefined, to: undefined },
  ]) assert.throws(() => r.lineage.removeEdge({ ...edge, actor: 'admin' }), code('not_found'));
  assert.equal(r.lineage.log.length, before);
  assert.equal(r.lineage.listEdges().length, 1);
});

test('lineage: exportState returns copies, so mutating it cannot alter the graph or its log', () => {
  const r = fresh();
  r.lineage.addEdge({ from: 'source:pg.sessions#state', to: 'object:Session#status', actor: 'etl' });
  const s = r.lineage.exportState();
  s.edges[0].actor = 'evil';
  s.log[0].actor = 'evil';
  s.edges.push({}); s.log.push({});
  assert.equal(r.lineage.listEdges()[0].actor, 'etl');
  assert.equal(r.lineage.log.length, 1);
  assert.equal(r.lineage.log[0].actor, 'etl');
});
