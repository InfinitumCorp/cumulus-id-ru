import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OntologyRegistry, OntologyError, seedDomain,
  saveOntology, loadOntology, serializeOntology, deserializeOntology,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const code = (c) => (e) => e instanceof OntologyError && e.code === c;

function populated() {
  let tick = 0;
  const r = seedDomain(new OntologyRegistry({ now: () => new Date(Date.parse(T) + 1000 * tick++).toISOString() }));
  const t0 = '2026-12-20T08:00:00Z';
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: t0, displayName: 'Ivan' });
  r.putObject('Organization', { id: 'o1', name: 'Infinitum', createdAt: t0 });
  r.putObject('Role', { id: 'admin', name: 'Administrator' });
  r.putObject('Device', { id: 'd1', kind: 'mobile', firstSeenAt: t0 });
  r.putObject('Account', { id: 'a1', identityId: 'i1', status: 'active', createdAt: t0, failedLoginCount: 2 });
  r.link('Identity-has-Account', 'i1', 'a1');
  r.link('Account-member_of-Organization', 'a1', 'o1');
  r.link('Account-has-Role', 'a1', 'admin');
  for (const [id, st] of [['s1', 'active'], ['s2', 'revoked']]) {
    r.putObject('Session', { id, accountId: 'a1', status: st, startedAt: t0, expiresAt: '2026-12-21T08:00:00Z' });
    r.link('Session-on-Device', id, 'd1');
  }
  r.putObject('LoginAttempt', { id: 'l1', accountId: 'a1', outcome: 'failure', at: t0, method: 'passkey' });
  // A schema bump and a deprecation must survive the round trip.
  const org = r.getObjectType('Organization');
  r.registerObjectType({ ...org, properties: { ...org.properties, country: 'string' } });
  return r;
}

const tmp = () => mkdtempSync(join(tmpdir(), 'onto-'));

test('persistence: save/load round-trips definitions, versions, objects, links and history', (t) => {
  const dir = tmp(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = populated();
  const file = join(dir, 'ontology.json');
  saveOntology(file, r);
  const back = loadOntology(file);
  assert.deepEqual(back.exportState(), r.exportState());
  assert.equal(back.getObjectType('Organization').version, 2);
  assert.deepEqual(back.history, r.history);
  assert.deepEqual(back.computeMetric('active_sessions'), r.computeMetric('active_sessions'));
  assert.deepEqual(back.computeMetric('failed_logins'), [{ group: {}, value: 1 }]);
  // Same state serialises to the same bytes (stable order).
  assert.equal(serializeOntology(back), readFileSync(file, 'utf8'));
  // Rules still bind after a reload: cardinality and schema validation.
  back.putObject('Device', { id: 'd2', kind: 'desktop', firstSeenAt: '2026-12-20T09:00:00Z' });
  assert.throws(() => back.link('Session-on-Device', 's1', 'd2'), code('cardinality'));
  assert.throws(() => back.putObject('Account', { id: 'a2', identityId: 'i1', status: 'bogus', createdAt: T }), code('invalid_object'));
  // Owner-only and no temp files left behind.
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ['ontology.json']);
});

test('persistence: deprecated types load and stay deprecated', () => {
  const r = populated();
  r.deprecateObjectType('Device', 'replaced by Authenticator');
  const back = deserializeOntology(serializeOntology(r));
  assert.equal(back.getObjectType('Device').deprecated.reason, 'replaced by Authenticator');
  assert.ok(back.getLinkType('Session-on-Device'));
  assert.throws(() => back.registerLinkType({ name: 'X', sourceType: 'Device', targetType: 'Role' }), code('deprecated'));
});

test('persistence: missing file loads as null; empty registry round-trips', (t) => {
  const dir = tmp(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(loadOntology(join(dir, 'nope.json')), null);
  const file = join(dir, 'empty.json');
  saveOntology(file, new OntologyRegistry());
  assert.deepEqual(loadOntology(file).exportState(), new OntologyRegistry().exportState());
});

test('persistence: corrupted or edited files are refused', () => {
  const text = serializeOntology(populated());
  assert.throws(() => deserializeOntology('{not json'), code('invalid_snapshot'));
  assert.throws(() => deserializeOntology(text.replace('"Infinitum"', '"Evil"')), code('invalid_snapshot'));
  assert.throws(() => deserializeOntology(JSON.stringify({ ...JSON.parse(text), format: 'other/9' })), code('invalid_snapshot'));
});

test('persistence: a correctly digested but invalid state is still refused', async () => {
  const { createHash } = await import('node:crypto');
  const { canonicalJson } = await import('../tools/ontology.mjs');
  const reseal = (mut) => {
    const doc = JSON.parse(serializeOntology(populated()));
    mut(doc.state);
    doc.sha256 = createHash('sha256').update(canonicalJson(doc.state)).digest('hex');
    return JSON.stringify(doc);
  };
  // A secret smuggled into a stored object.
  assert.throws(() => deserializeOntology(reseal((s) => { s.objects.Account[0].secret = 'x'; })), code('invalid_object'));
  // A secret-named property smuggled into a stored definition.
  assert.throws(() => deserializeOntology(reseal((s) => {
    s.objectTypes.find((d) => d.name === 'Account').properties.apiKey = { type: 'string', required: false };
  })), code('secret_property'));
  // A definition not in canonical form (normalisation would change it).
  assert.throws(() => deserializeOntology(reseal((s) => {
    s.objectTypes.find((d) => d.name === 'Account').properties.id.required = false;
  })), code('invalid_snapshot'));
  // A cardinality violation written straight into the links.
  assert.throws(() => deserializeOntology(reseal((s) => {
    s.objects.Device.push({ id: 'd9', kind: 'mobile', firstSeenAt: '2026-12-20T08:00:00Z' });
    s.links['Session-on-Device'].push({ source: 's1', target: 'd9', createdAt: T });
  })), code('cardinality'));
  // A dangling link.
  assert.throws(() => deserializeOntology(reseal((s) => {
    s.links['Account-has-Role'].push({ source: 'a1', target: 'ghost', createdAt: T });
  })), code('invalid_snapshot'));
  // A duplicate primary key.
  assert.throws(() => deserializeOntology(reseal((s) => { s.objects.Role.push({ ...s.objects.Role[0] }); })), code('invalid_snapshot'));
  // An impossible calendar date (Feb 31) in a link timestamp.
  assert.throws(() => deserializeOntology(reseal((s) => {
    s.links['Account-has-Role'][0].createdAt = '2026-02-31T00:00:00Z';
  })), code('invalid_snapshot'));
  // Impossible calendar dates in the other timestamp-bearing fields.
  assert.throws(() => deserializeOntology(reseal((s) => { s.history[0].at = '2026-04-31T00:00:00Z'; })), code('invalid_snapshot'));
  assert.throws(() => deserializeOntology(reseal((s) => { s.metrics[0].createdAt = '2026-02-29T00:00:00Z'; })), code('invalid_snapshot'));
  assert.throws(() => deserializeOntology(reseal((s) => { s.objectTypes[0].updatedAt = '2026-13-01T00:00:00Z'; })), code('invalid_snapshot'));
  // A bad version number.
  assert.throws(() => deserializeOntology(reseal((s) => { s.metrics[0].version = 0; })), code('invalid_snapshot'));
});

test('persistence: a failed write leaves the previous file intact and no temp file', (t) => {
  const dir = tmp(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'ontology.json');
  const r = populated();
  saveOntology(file, r);
  const before = readFileSync(file, 'utf8');
  r.putObject('Role', { id: 'auditor', name: 'Auditor' });
  assert.throws(() => saveOntology(file, r, { fsync: () => { throw new Error('EIO: fsync failed'); } }), /EIO/);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.deepEqual(readdirSync(dir), ['ontology.json']);
  // And a good save afterwards replaces it.
  saveOntology(file, r);
  assert.ok(loadOntology(file).getObject('Role', 'auditor'));
  // A stray non-file at the temp-name pattern is never followed: writes use O_EXCL on a random name.
  writeFileSync(join(dir, 'ontology.json.deadbeefdeadbeef.tmp'), 'x');
  saveOntology(file, r);
  assert.equal(readFileSync(join(dir, 'ontology.json.deadbeefdeadbeef.tmp'), 'utf8'), 'x');
});

test('a file without a state object is refused with an OntologyError, not a TypeError', () => {
  const fmt = JSON.parse(serializeOntology(new OntologyRegistry())).format;
  for (const doc of [{ format: fmt, sha256: 'x' }, { format: fmt, sha256: 'x', state: null }, { format: fmt, sha256: 'x', state: [] }, { format: fmt, sha256: 'x', state: 'a' }]) {
    assert.throws(() => deserializeOntology(JSON.stringify(doc)), code('invalid_snapshot'));
  }
});

test('a file saved with a leading UTF-8 BOM still loads', () => {
  const r = new OntologyRegistry();
  assert.ok(deserializeOntology('﻿' + serializeOntology(r)));
  assert.throws(() => deserializeOntology('﻿'), code('invalid_snapshot'));
});

test('persistence: non-document inputs are refused with invalid_snapshot', () => {
  const good = JSON.parse(serializeOntology(populated()));
  const bad = [
    '', 'null', '[]', '42', '"text"', '{}',
    JSON.stringify({ ...good, format: 'other/1' }),
    JSON.stringify({ ...good, state: [] }),
    JSON.stringify({ ...good, sha256: 123 }),
    JSON.stringify({ format: good.format, state: good.state }),
  ];
  for (const text of bad) assert.throws(() => deserializeOntology(text), code('invalid_snapshot'), text.slice(0, 40));
});

test('persistence: saving into a missing directory fails cleanly; loading a non-JSON file is invalid_snapshot', (t) => {
  const dir = tmp(); t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => saveOntology(join(dir, 'nope', 'ontology.json'), populated()), (e) => e.code === 'ENOENT');
  assert.deepEqual(readdirSync(dir), []);
  const file = join(dir, 'garbage.json');
  writeFileSync(file, 'not json at all');
  assert.throws(() => loadOntology(file), code('invalid_snapshot'));
  assert.throws(() => loadOntology(dir), (e) => e.code === 'EISDIR');
});

test('persistence: absurdly deep nesting is invalid_snapshot, not a stack overflow', () => {
  const n = 200000;
  const text = `{"format":"cumulus-id-ontology-file/1","sha256":"x","state":${'{"a":'.repeat(n)}1${'}'.repeat(n)}}`;
  assert.throws(() => deserializeOntology(text), code('invalid_snapshot'));
});
