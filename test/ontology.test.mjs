import test from 'node:test';
import assert from 'node:assert/strict';
import { OntologyRegistry, OntologyError, filterMatches } from '../tools/ontology.mjs';

function clock() {
  let n = 0;
  return () => new Date(Date.UTC(2026, 11, 20, 0, 0, n++)).toISOString();
}
const reg = () => new OntologyRegistry({ now: clock() });
const code = (c) => (e) => e instanceof OntologyError && e.code === c;

const person = {
  name: 'Person', primaryKey: 'id', tags: ['b', 'a', 'a'],
  properties: { id: { type: 'string', required: true }, age: 'integer', kind: { type: 'enum', values: ['x', 'y'] }, at: 'timestamp' },
};

test('object type: registered with version 1, normalised and frozen', () => {
  const r = reg();
  const t = r.registerObjectType(person);
  assert.equal(t.version, 1);
  assert.deepEqual(t.tags, ['a', 'b']);
  assert.equal(t.properties.id.required, true);
  assert.equal(t.properties.age.type, 'integer');
  assert.ok(Object.isFrozen(t) && Object.isFrozen(t.properties.age));
  assert.deepEqual(r.history.map((h) => [h.kind, h.name, h.version, h.change]), [['objectType', 'Person', 1, 'created']]);
});

test('object type: invalid definitions are refused', () => {
  const r = reg();
  assert.throws(() => r.registerObjectType({ ...person, name: 'person' }), code('invalid_definition'));
  assert.throws(() => r.registerObjectType({ ...person, primaryKey: 'nope' }), code('invalid_definition'));
  assert.throws(() => r.registerObjectType({ ...person, primaryKey: 'at' }), code('invalid_definition'));
  assert.throws(() => r.registerObjectType({ ...person, properties: { id: 'string', x: 'blob' } }), code('invalid_definition'));
  assert.throws(() => r.registerObjectType({ ...person, properties: { id: 'string', e: { type: 'enum', values: [] } } }), code('invalid_definition'));
  assert.throws(() => r.registerObjectType({ ...person, tags: ['Bad Tag'] }), code('invalid_definition'));
  assert.throws(() => r.registerObjectType({ ...person, metadata: { x: {} } }), code('invalid_definition'));
});

test('object type: secret material is never part of the schema', () => {
  const r = reg();
  for (const n of ['password', 'totpSecret', 'privateKey', 'refreshToken', 'apiKey', 'signingKey']) {
    assert.throws(() => r.registerObjectType({ ...person, properties: { id: 'string', [n]: 'string' } }), code('secret_property'), n);
  }
  assert.throws(() => r.registerObjectType({ ...person, properties: { id: 'string', blob: { type: 'string', classification: 'secret' } } }), code('secret_property'));
});

test('object type: identical re-registration is a no-op, a change bumps the version', () => {
  const r = reg();
  r.registerObjectType(person);
  assert.equal(r.registerObjectType(person).version, 1);
  const t2 = r.registerObjectType({ ...person, properties: { ...person.properties, nick: 'string' } });
  assert.equal(t2.version, 2);
  assert.equal(t2.createdAt, r.getObjectType('Person').createdAt);
  assert.deepEqual(r.history.map((h) => h.version), [1, 2]);
  assert.throws(() => r.registerObjectType({ ...person, primaryKey: 'age', properties: { ...person.properties, age: { type: 'integer', required: true } } }), code('incompatible_change'));
});

test('object type: breaking changes are refused while objects exist', () => {
  const r = reg();
  r.registerObjectType(person);
  r.putObject('Person', { id: 'p1', kind: 'x' });
  const { age, ...noAge } = person.properties;
  assert.throws(() => r.registerObjectType({ ...person, properties: noAge }), code('incompatible_change'));
  assert.throws(() => r.registerObjectType({ ...person, properties: { ...person.properties, age: 'string' } }), code('incompatible_change'));
  assert.throws(() => r.registerObjectType({ ...person, properties: { ...person.properties, age: { type: 'integer', required: true } } }), code('incompatible_change'));
  assert.throws(() => r.registerObjectType({ ...person, properties: { ...person.properties, kind: { type: 'enum', values: ['y'] } } }), code('incompatible_change'));
  assert.equal(r.registerObjectType({ ...person, properties: { ...person.properties, kind: { type: 'enum', values: ['x', 'y', 'z'] } } }).version, 2);
});

test('object type: deprecation is versioned and blocks new links and metrics', () => {
  const r = reg();
  r.registerObjectType(person);
  assert.throws(() => r.deprecateObjectType('Person', ' '), code('invalid_definition'));
  const d = r.deprecateObjectType('Person', 'replaced by Identity');
  assert.equal(d.version, 2);
  assert.equal(d.deprecated.reason, 'replaced by Identity');
  assert.throws(() => r.registerLinkType({ name: 'P-P', sourceType: 'Person', targetType: 'Person' }), code('deprecated'));
  assert.throws(() => r.registerMetric({ name: 'people', objectType: 'Person', aggregation: 'count' }), code('deprecated'));
  // A later schema change keeps the deprecation.
  assert.ok(r.registerObjectType({ ...person, properties: { ...person.properties, nick: 'string' } }).deprecated);
});

test('writes: objects are validated against the schema', () => {
  const r = reg();
  r.registerObjectType(person);
  assert.throws(() => r.putObject('Person', { age: 3 }), code('invalid_object'));
  assert.throws(() => r.putObject('Person', { id: 'p', age: 1.5 }), code('invalid_object'));
  assert.throws(() => r.putObject('Person', { id: 'p', kind: 'z' }), code('invalid_object'));
  assert.throws(() => r.putObject('Person', { id: 'p', at: '2026-13-45' }), code('invalid_object'));
  assert.throws(() => r.putObject('Person', { id: 'p', extra: 1 }), code('invalid_object'));
  assert.throws(() => r.putObject('Nope', { id: 'p' }), code('not_found'));
  const o = r.putObject('Person', { id: 'p', age: 4, at: '2026-12-20T10:00:00+03:00', kind: null });
  assert.deepEqual(r.getObject('Person', 'p'), { id: 'p', age: 4, at: '2026-12-20T10:00:00+03:00' });
  assert.ok(Object.isFrozen(o));
  assert.equal(r.getObject('Person', 'q'), null);
});

test('links: type constraints, existence and duplicates', () => {
  const r = reg();
  r.registerObjectType(person);
  r.registerObjectType({ name: 'Pet', primaryKey: 'id', properties: { id: 'string' } });
  assert.throws(() => r.registerLinkType({ name: 'owns', sourceType: 'Person', targetType: 'Ghost' }), code('invalid_definition'));
  assert.throws(() => r.registerLinkType({ name: 'owns', sourceType: 'Person', targetType: 'Pet', cardinality: 'some' }), code('invalid_definition'));
  const lt = r.registerLinkType({ name: 'owns', sourceType: 'Person', targetType: 'Pet' });
  assert.equal(lt.cardinality, 'many-to-many');
  assert.equal(lt.directional, true);
  assert.throws(() => r.registerLinkType({ name: 'owns', sourceType: 'Pet', targetType: 'Person' }), code('incompatible_change'));
  r.putObject('Person', { id: 'p1' });
  r.putObject('Pet', { id: 'd1' });
  assert.throws(() => r.link('owns', 'd1', 'p1'), code('not_found'));
  r.link('owns', 'p1', 'd1');
  assert.throws(() => r.link('owns', 'p1', 'd1'), code('duplicate_link'));
  r.unlink('owns', 'p1', 'd1');
  assert.throws(() => r.unlink('owns', 'p1', 'd1'), code('not_found'));
});

test('links: cardinality is enforced for every kind', () => {
  const r = reg();
  r.registerObjectType({ name: 'A', primaryKey: 'id', properties: { id: 'string' } });
  r.registerObjectType({ name: 'B', primaryKey: 'id', properties: { id: 'string' } });
  for (const id of ['a1', 'a2']) r.putObject('A', { id });
  for (const id of ['b1', 'b2']) r.putObject('B', { id });
  const cases = {
    'one-to-one': [false, false, false],
    'one-to-many': [true, false, false],
    'many-to-one': [false, true, false],
    'many-to-many': [true, true, true],
  };
  for (const [card, [aMany, bMany, both]] of Object.entries(cases)) {
    const n = `l-${card}`;
    r.registerLinkType({ name: n, sourceType: 'A', targetType: 'B', cardinality: card });
    r.link(n, 'a1', 'b1');
    const ok = (fn, allowed) => (allowed ? fn() : assert.throws(fn, code('cardinality'), card));
    ok(() => r.link(n, 'a1', 'b2'), aMany); // a1 gets a second target
    ok(() => r.link(n, 'a2', 'b1'), bMany); // b1 gets a second source
    if (both) r.link(n, 'a2', 'b2');
  }
  // Tightening a link type's cardinality must still fit the stored links.
  assert.throws(() => r.registerLinkType({ name: 'l-many-to-many', sourceType: 'A', targetType: 'B', cardinality: 'one-to-one' }), code('cardinality'));
  assert.equal(r.getLinkType('l-many-to-many').version, 1);
});

test('links: deleting an object removes its links', () => {
  const r = reg();
  r.registerObjectType({ name: 'A', primaryKey: 'id', properties: { id: 'string' } });
  r.registerLinkType({ name: 'self', sourceType: 'A', targetType: 'A' });
  for (const id of ['x', 'y', 'z']) r.putObject('A', { id });
  r.link('self', 'x', 'y');
  r.link('self', 'y', 'z');
  r.link('self', 'z', 'x');
  assert.equal(r.deleteObject('A', 'y'), 2);
  assert.deepEqual(r.listLinks('self').map((e) => [e.source, e.target]), [['z', 'x']]);
  assert.throws(() => r.deleteObject('A', 'y'), code('not_found'));
});

test('metrics: definitions are validated and versioned', () => {
  const r = reg();
  r.registerObjectType(person);
  assert.throws(() => r.registerMetric({ name: 'Bad-Name', objectType: 'Person', aggregation: 'count' }), code('invalid_definition'));
  assert.throws(() => r.registerMetric({ name: 'm', objectType: 'Ghost', aggregation: 'count' }), code('invalid_definition'));
  assert.throws(() => r.registerMetric({ name: 'm', objectType: 'Person', aggregation: 'median' }), code('invalid_definition'));
  assert.throws(() => r.registerMetric({ name: 'm', objectType: 'Person', aggregation: 'sum', property: 'kind' }), code('invalid_definition'));
  assert.throws(() => r.registerMetric({ name: 'm', objectType: 'Person', aggregation: 'count', property: 'age' }), code('invalid_definition'));
  assert.throws(() => r.registerMetric({ name: 'm', objectType: 'Person', aggregation: 'count', filter: [{ property: 'kind', op: 'eq', value: 'q' }] }), code('invalid_object'));
  assert.throws(() => r.registerMetric({ name: 'm', objectType: 'Person', aggregation: 'count', filter: [{ property: 'nope', op: 'eq', value: 1 }] }), code('invalid_definition'));
  assert.throws(() => r.registerMetric({ name: 'm', objectType: 'Person', aggregation: 'count', filter: [{ property: 'age', op: 'like', value: 1 }] }), code('invalid_definition'));
  const m = r.registerMetric({ name: 'xs', objectType: 'Person', aggregation: 'count', filter: [{ property: 'kind', op: 'eq', value: 'x' }] });
  assert.equal(m.version, 1);
  // One canonical computation per name: changing it is a new version, not a second metric.
  assert.equal(r.registerMetric({ name: 'xs', objectType: 'Person', aggregation: 'count', filter: [{ property: 'kind', op: 'in', value: ['x'] }] }).version, 2);
  assert.equal(r.metrics.size, 1);
});

test('metrics: computed with filters and group-by', () => {
  const r = reg();
  r.registerObjectType(person);
  const rows = [
    { id: '1', age: 10, kind: 'x', at: '2026-12-20T09:00:00Z' },
    { id: '2', age: 20, kind: 'x', at: '2026-12-20T12:00:00+03:00' },
    { id: '3', age: 40, kind: 'y', at: '2026-12-20T08:00:00Z' },
    { id: '4', kind: 'y' },
  ];
  for (const o of rows) r.putObject('Person', o);
  r.registerMetric({ name: 'people', objectType: 'Person', aggregation: 'count' });
  r.registerMetric({ name: 'total_age', objectType: 'Person', aggregation: 'sum', property: 'age' });
  r.registerMetric({ name: 'mean_age', objectType: 'Person', aggregation: 'avg', property: 'age' });
  r.registerMetric({ name: 'latest', objectType: 'Person', aggregation: 'max', property: 'at' });
  r.registerMetric({ name: 'kinds', objectType: 'Person', aggregation: 'count_distinct', property: 'kind' });
  r.registerMetric({ name: 'adults', objectType: 'Person', aggregation: 'count', filter: [{ property: 'age', op: 'gte', value: 18 }] });
  assert.deepEqual(r.computeMetric('people'), [{ group: {}, value: 4 }]);
  assert.deepEqual(r.computeMetric('total_age'), [{ group: {}, value: 70 }]);
  assert.deepEqual(r.computeMetric('mean_age', { groupBy: ['kind'] }), [{ group: { kind: 'x' }, value: 15 }, { group: { kind: 'y' }, value: 40 }]);
  // 12:00+03:00 is 09:00Z, so the latest instant is 09:00Z (row 1 wins the tie by order).
  assert.deepEqual(r.computeMetric('latest'), [{ group: {}, value: '2026-12-20T09:00:00Z' }]);
  assert.deepEqual(r.computeMetric('kinds'), [{ group: {}, value: 2 }]);
  assert.deepEqual(r.computeMetric('adults'), [{ group: {}, value: 2 }]);
  assert.deepEqual(r.computeMetric('adults', { filter: [{ property: 'kind', op: 'eq', value: 'x' }] }), [{ group: {}, value: 1 }]);
  assert.deepEqual(r.computeMetric('people', { filter: [{ property: 'at', op: 'lt', value: '2026-12-20T08:30:00Z' }] }), [{ group: {}, value: 1 }]);
  assert.throws(() => r.computeMetric('people', { groupBy: ['nope'] }), code('invalid_query'));
  assert.throws(() => r.computeMetric('ghost'), code('not_found'));
});

test('canonicalJson matches JSON semantics for undefined array slots', async () => {
  const { canonicalJson } = await import('../tools/ontology/registry.mjs');
  assert.equal(canonicalJson([undefined, 1]), '[null,1]');
  assert.equal(canonicalJson({ b: [undefined], a: undefined }), '{"b":[null]}');
});

test('metadata rejects non-finite numbers', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    assert.throws(() => reg().registerObjectType({ ...person, metadata: { x: bad } }), code('invalid_definition'));
  }
  assert.doesNotThrow(() => reg().registerObjectType({ ...person, metadata: { x: 1.5 } }));
});

test('timestamp rejects impossible calendar dates', () => {
  const r = reg();
  r.registerObjectType(person);
  const mk = (at) => () => r.validateObject('Person', { id: 'p', at });
  assert.throws(mk('2026-02-31T00:00:00Z'), code('invalid_object'));
  assert.throws(mk('2026-04-31T00:00:00Z'), code('invalid_object'));
  assert.throws(mk('2027-02-29T00:00:00Z'), code('invalid_object'));
  assert.throws(mk('2026-01-01T24:00:00Z'), code('invalid_object')); // hour 24 rolls into the next day
  assert.doesNotThrow(mk('2028-02-29T00:00:00Z'));
});

test('ordered filters on string properties fall back to lexical order for impossible ISO-like dates', () => {
  const r = reg();
  r.registerObjectType({ name: 'Note', primaryKey: 'id', properties: { id: { type: 'string', required: true }, label: 'string' } });
  r.putObject('Note', { id: 'n', label: '2026-02-31T00:00:00Z' });
  const [f] = r.normalizeFilter('Note', [{ property: 'label', op: 'gt', value: '2026-02-30T00:00:00Z' }]);
  assert.equal(filterMatches({ label: '2026-02-31T00:00:00Z' }, f), true);
  const [g] = r.normalizeFilter('Note', [{ property: 'label', op: 'lt', value: '2026-02-30T00:00:00Z' }]);
  assert.equal(filterMatches({ label: '2026-02-31T00:00:00Z' }, g), false);
});

test('ordered filters distinguish timestamps that differ below one millisecond', () => {
  const r = reg();
  r.registerObjectType({ name: 'Ev', primaryKey: 'id', properties: { id: { type: 'string', required: true }, at: 'timestamp' } });
  const [gt] = r.normalizeFilter('Ev', [{ property: 'at', op: 'gt', value: '2026-01-01T00:00:00.0001Z' }]);
  assert.equal(filterMatches({ at: '2026-01-01T00:00:00.0002Z' }, gt), true);
  assert.equal(filterMatches({ at: '2026-01-01T00:00:00.0001Z' }, gt), false);
  assert.equal(filterMatches({ at: '2026-01-01T00:00:00.0000009Z' }, gt), false);
  const [lte] = r.normalizeFilter('Ev', [{ property: 'at', op: 'lte', value: '2026-01-01T00:00:00.0001Z' }]);
  assert.equal(filterMatches({ at: '2026-01-01T00:00:00.00010Z' }, lte), true);
});

test('ordered filters compare timestamps across UTC offsets, including sub-millisecond ties', () => {
  const r = reg();
  r.registerObjectType({ name: 'Ev2', primaryKey: 'id', properties: { id: { type: 'string', required: true }, at: 'timestamp' } });
  const [gt] = r.normalizeFilter('Ev2', [{ property: 'at', op: 'gt', value: '2026-01-01T03:00:00.0001+03:00' }]);
  assert.equal(filterMatches({ at: '2026-01-01T00:00:00.0002Z' }, gt), true);
  assert.equal(filterMatches({ at: '2026-01-01T00:00:00.0001Z' }, gt), false);
  assert.equal(filterMatches({ at: '2025-12-31T23:59:59.9999Z' }, gt), false);
  const [lt] = r.normalizeFilter('Ev2', [{ property: 'at', op: 'lt', value: '2026-01-01T00:00:00Z' }]);
  assert.equal(filterMatches({ at: '2026-01-01T02:59:59+03:00' }, lt), true);
  assert.equal(filterMatches({ at: '2026-01-01T03:00:00+03:00' }, lt), false);
});

test('timestamp rejects out-of-range seconds, minutes and UTC offsets', () => {
  const r = reg();
  r.registerObjectType(person);
  const mk = (at) => () => r.validateObject('Person', { id: 'p', at });
  for (const bad of ['2026-01-01T00:00:60Z', '2026-01-01T00:60:00Z', '2026-01-01T00:00:00+24:00', '2026-01-01T00:00:00+05:60', '2026-01-01T00:00:00', '2026-01-01 00:00:00Z']) {
    assert.throws(mk(bad), code('invalid_object'), bad);
  }
  assert.doesNotThrow(mk('2026-01-01T00:00:00+23:59'));
  assert.doesNotThrow(mk('2026-01-01T00:00:00-00:00'));
});

test('min/max timestamp metrics break sub-millisecond ties like ordered filters', () => {
  const r = reg();
  r.registerObjectType({ name: 'Ev3', primaryKey: 'id', properties: { id: { type: 'string', required: true }, at: 'timestamp' } });
  r.putObject('Ev3', { id: 'a', at: '2026-01-01T00:00:00.0002Z' });
  r.putObject('Ev3', { id: 'b', at: '2026-01-01T03:00:00.0001+03:00' });
  r.registerMetric({ name: 'first3', objectType: 'Ev3', aggregation: 'min', property: 'at' });
  r.registerMetric({ name: 'last3', objectType: 'Ev3', aggregation: 'max', property: 'at' });
  assert.deepEqual(r.computeMetric('first3'), [{ group: {}, value: '2026-01-01T03:00:00.0001+03:00' }]);
  assert.deepEqual(r.computeMetric('last3'), [{ group: {}, value: '2026-01-01T00:00:00.0002Z' }]);
});

test('min/max metrics order numbers numerically and yield null with no values', () => {
  const r = reg();
  r.registerObjectType({ name: 'Ev4', primaryKey: 'id', properties: { id: { type: 'string', required: true }, n: 'number' } });
  r.registerMetric({ name: 'lo4', objectType: 'Ev4', aggregation: 'min', property: 'n' });
  r.registerMetric({ name: 'hi4', objectType: 'Ev4', aggregation: 'max', property: 'n' });
  r.putObject('Ev4', { id: 'a', n: 10 });
  r.putObject('Ev4', { id: 'b', n: 9 });
  r.putObject('Ev4', { id: 'c', n: -2.5 });
  r.putObject('Ev4', { id: 'd' });
  assert.deepEqual(r.computeMetric('lo4'), [{ group: {}, value: -2.5 }]);
  assert.deepEqual(r.computeMetric('hi4'), [{ group: {}, value: 10 }]);
  const empty = reg();
  empty.registerObjectType({ name: 'Ev4', primaryKey: 'id', properties: { id: { type: 'string', required: true }, n: 'number' } });
  empty.registerMetric({ name: 'lo4', objectType: 'Ev4', aggregation: 'min', property: 'n' });
  empty.putObject('Ev4', { id: 'x' });
  assert.deepEqual(empty.computeMetric('lo4'), [{ group: {}, value: null }]);
});

test('ordered filters on string properties compare lexically even when values look like timestamps', () => {
  const r = reg();
  r.registerObjectType({ name: 'Tag', primaryKey: 'id', properties: { id: { type: 'string', required: true }, label: 'string' } });
  // As instants these are equal (03:00+03:00 == 00:00Z); as plain strings "…03:00:00+03:00" > "…00:00:00Z".
  const [f] = r.normalizeFilter('Tag', [{ property: 'label', op: 'gt', value: '2026-01-01T00:00:00Z' }]);
  assert.equal(filterMatches({ label: '2026-01-01T03:00:00+03:00' }, f), true);
});

test('count_distinct on timestamps counts equal instants once across UTC offsets', () => {
  const r = reg();
  r.registerObjectType(person);
  r.putObject('Person', { id: '1', at: '2026-12-20T09:00:00Z' });
  r.putObject('Person', { id: '2', at: '2026-12-20T12:00:00+03:00' });
  r.putObject('Person', { id: '3', at: '2026-12-20T09:00:00.0005Z' });
  r.registerMetric({ name: 'instants', objectType: 'Person', aggregation: 'count_distinct', property: 'at' });
  assert.deepEqual(r.computeMetric('instants'), [{ group: {}, value: 2 }]);
});

test('eq/ne/in filters on timestamps match equal instants across UTC offsets; strings stay exact', () => {
  const r = reg();
  r.registerObjectType({ name: 'Tm', primaryKey: 'id', properties: { id: { type: 'string', required: true }, at: 'timestamp', label: 'string' } });
  const o = { at: '2026-12-20T12:00:00+03:00', label: '2026-12-20T12:00:00+03:00' };
  const f = (property, op, value) => r.normalizeFilter('Tm', [{ property, op, value }])[0];
  assert.equal(filterMatches(o, f('at', 'eq', '2026-12-20T09:00:00Z')), true);
  assert.equal(filterMatches(o, f('at', 'ne', '2026-12-20T09:00:00Z')), false);
  assert.equal(filterMatches(o, f('at', 'in', ['2026-12-21T09:00:00Z', '2026-12-20T09:00:00Z'])), true);
  assert.equal(filterMatches(o, f('at', 'eq', '2026-12-20T09:00:00.0005Z')), false);
  assert.equal(filterMatches(o, f('label', 'eq', '2026-12-20T09:00:00Z')), false);
});

test('groupBy on a timestamp property merges equal instants across UTC offsets', () => {
  const r = reg();
  r.registerObjectType(person);
  r.putObject('Person', { id: '1', at: '2026-12-20T09:00:00Z' });
  r.putObject('Person', { id: '2', at: '2026-12-20T12:00:00+03:00' });
  r.putObject('Person', { id: '3', at: '2026-12-20T09:00:00.0005Z' });
  r.registerMetric({ name: 'n', objectType: 'Person', aggregation: 'count' });
  const out = r.computeMetric('n', { groupBy: ['at'] });
  assert.deepEqual(out.map((g) => g.value).sort(), [1, 2]);
});

test('groupBy results are ordered by typed value: numbers numerically, timestamps chronologically, nulls last', () => {
  const r = reg();
  r.registerObjectType(person);
  r.putObject('Person', { id: '1', age: 10, at: '2026-12-20T10:00:00+03:00' });
  r.putObject('Person', { id: '2', age: 9, at: '2026-12-20T08:00:00Z' });
  r.putObject('Person', { id: '3', age: 100 });
  r.putObject('Person', { id: '4' });
  r.registerMetric({ name: 'n', objectType: 'Person', aggregation: 'count' });
  assert.deepEqual(r.computeMetric('n', { groupBy: ['age'] }).map((g) => g.group.age), [9, 10, 100, null]);
  assert.deepEqual(r.computeMetric('n', { groupBy: ['at'] }).map((g) => g.group.at), ['2026-12-20T10:00:00+03:00', '2026-12-20T08:00:00Z', null]);
});

test('sum/avg skip missing values: sum is 0 and avg is null when a group has none', () => {
  const r = reg();
  r.registerObjectType({ name: 'Ev5', primaryKey: 'id', properties: { id: { type: 'string', required: true }, g: 'string', n: 'number' } });
  r.registerMetric({ name: 'sum5', objectType: 'Ev5', aggregation: 'sum', property: 'n' });
  r.registerMetric({ name: 'avg5', objectType: 'Ev5', aggregation: 'avg', property: 'n' });
  r.putObject('Ev5', { id: 'a', g: 'x', n: 1 });
  r.putObject('Ev5', { id: 'b', g: 'x', n: 2 });
  r.putObject('Ev5', { id: 'c', g: 'y' });
  assert.deepEqual(r.computeMetric('sum5', { groupBy: ['g'] }), [{ group: { g: 'x' }, value: 3 }, { group: { g: 'y' }, value: 0 }]);
  assert.deepEqual(r.computeMetric('avg5', { groupBy: ['g'] }), [{ group: { g: 'x' }, value: 1.5 }, { group: { g: 'y' }, value: null }]);
});
