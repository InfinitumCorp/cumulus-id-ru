import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OntologyRegistry, OntologyError, seedDomain, seedDomainActions, ActionEngine, AuditLog, Policy,
  DOMAIN_POLICY, AUDIT_GENESIS, verifyAuditChain, normalizePrincipal, permissionCovers,
} from '../tools/ontology.mjs';

const T = '2026-12-20T00:00:00.000Z';
const code = (c) => (e) => e instanceof OntologyError && e.code === c;

const admin = { id: 'u:sec', roles: ['security_admin'], attributes: { accountId: 'a9' } };
const access = { id: 'u:access', roles: ['access_admin'], attributes: { accountId: 'a2' } };
const member1 = { id: 'u:one', roles: ['member'], attributes: { accountId: 'a1' } };
const agent = { id: 'agent:copilot', roles: ['agent_readonly'] };

function world({ audit } = {}) {
  let tick = 0;
  const r = seedDomain(new OntologyRegistry({ now: () => new Date(Date.parse(T) + 1000 * tick++).toISOString() }));
  r.putObject('Identity', { id: 'i1', status: 'active', createdAt: T, displayName: 'Ivan' });
  for (const id of ['a1', 'a2', 'a9']) r.putObject('Account', { id, identityId: 'i1', status: 'active', createdAt: T });
  r.putObject('Role', { id: 'r_ops', name: 'ops' });
  const sess = [['s1', 'a1', 'active'], ['s2', 'a1', 'active'], ['s3', 'a2', 'active'], ['s4', 'a1', 'revoked']];
  for (const [id, acc, status] of sess) {
    r.putObject('Session', { id, accountId: acc, status, startedAt: T, expiresAt: '2026-12-21T00:00:00.000Z' });
    r.link('Account-has-Session', acc, id);
  }
  const engine = seedDomainActions(new ActionEngine(r, { policy: DOMAIN_POLICY, audit }));
  return { r, engine };
}

const snapshot = (r) => JSON.stringify({ ...r.exportState(), history: undefined });

test('actions: definitions are validated on registration', () => {
  const { engine } = world();
  const base = {
    name: 'x_y', objectType: 'Session', targetParam: 'sessionId',
    parameters: { sessionId: { type: 'objectRef', objectType: 'Session', required: true } },
    edits: [{ op: 'set', property: 'status', value: 'revoked' }],
  };
  assert.equal(engine.registerActionType(base).version, 1);
  assert.equal(engine.registerActionType(base).version, 1); // identical: no bump
  assert.equal(engine.registerActionType({ ...base, description: 'd' }).version, 2);
  const bad = (patch, c = 'invalid_definition') => assert.throws(() => engine.registerActionType({ ...base, ...patch }), code(c));
  bad({ name: 'BadName' });
  bad({ objectType: 'Nope' });
  bad({ targetParam: 'missing' });
  bad({ parameters: { sessionId: { type: 'string' } } }); // target must be an objectRef
  bad({ parameters: { sessionId: { type: 'objectRef', objectType: 'Account' } } }); // wrong type
  bad({ edits: [] });
  bad({ edits: [{ op: 'set', property: 'nope', value: 1 }] });
  bad({ edits: [{ op: 'set', property: 'id', value: 'z' }] }); // primary key
  bad({ edits: [{ op: 'set', property: 'status', value: 'gone' }] }); // outside enum
  bad({ edits: [{ op: 'set', property: 'status', value: { now: true } }] }); // now needs a timestamp
  bad({ edits: [{ op: 'set', property: 'status', value: { param: 'sessionId' } }] }); // string pk into enum
  bad({ edits: [{ op: 'eval', code: 'x' }] });
  bad({ edits: [{ op: 'link', linkType: 'Account-has-Role', source: 'target', target: 'target' }] }); // Session is not an Account
  bad({ edits: [{ op: 'setLinked', linkType: 'Account-has-Session', set: { status: 'revoked' } }] }); // link does not start at Session
  bad({ preconditions: [{ property: 'nope', op: 'eq', value: 1 }] });
  bad({ permission: 'action:*' });
  bad({ forbidSelf: { attribute: 'Bad Attr' } });
});

test('actions: policy definitions and principals are validated', () => {
  const { r } = world();
  assert.throws(() => new Policy(r, { roles: { Bad: [] } }), code('invalid_policy'));
  assert.throws(() => new Policy(r, { roles: { a: ['has space'] } }), code('invalid_policy'));
  assert.throws(() => new Policy(r, { rowRules: [{ objectType: 'Session', permission: '*', property: 'nope', attribute: 'x' }] }), code('invalid_policy'));
  assert.throws(() => new Policy(r, { columnRules: [{ objectType: 'Session', property: 'status' }] }), code('invalid_policy'));
  assert.throws(() => normalizePrincipal({ id: 'has space' }), code('invalid_principal'));
  assert.throws(() => normalizePrincipal({ id: 'u', roles: ['Admin'] }), code('invalid_principal'));
  assert.throws(() => normalizePrincipal({ id: 'u', attributes: { a: { nested: 1 } } }), code('invalid_principal'));
  assert.throws(() => normalizePrincipal({ id: 'u', attributes: { a: NaN } }), code('invalid_principal'));
  assert.throws(() => normalizePrincipal({ id: 'u', attributes: { a: [1, Infinity] } }), code('invalid_principal'));
  assert.ok(permissionCovers('action:*', 'action:revoke_session'));
  assert.ok(permissionCovers('*', 'write:Account.status'));
  assert.ok(!permissionCovers('action:revoke', 'action:revoke_session'));
  assert.ok(!permissionCovers('write:*', 'action:x'));
});

test('actions: commit changes the object, stamps time and writes a chained audit entry', () => {
  const { r, engine } = world();
  const res = engine.apply(member1, 'revoke_session', { sessionId: 's1', reason: 'lost phone' });
  assert.equal(res.outcome, 'committed');
  assert.deepEqual(res.target, { objectType: 'Session', id: 's1' });
  assert.equal(r.getObject('Session', 's1').status, 'revoked');
  assert.equal(r.getObject('Session', 's1').revokedAt, res.audit.at);
  assert.deepEqual(res.changes, [{ kind: 'update', objectType: 'Session', id: 's1', set: { status: { from: 'active', to: 'revoked' }, revokedAt: { from: null, to: res.audit.at } } }]);
  assert.equal(engine.audit.length, 1);
  const [e] = engine.audit.entries();
  assert.equal(e.seq, 1);
  assert.equal(e.prevHash, AUDIT_GENESIS);
  assert.equal(e.actor, 'u:one');
  assert.deepEqual(e.params, { sessionId: 's1', reason: 'lost phone' });
  assert.equal(e.actionHash, engine.getActionType('revoke_session').hash);
  assert.ok(Object.isFrozen(res) && Object.isFrozen(res.changes[0].set));
});

test('actions: RBAC denies a principal without the permission, audits it, changes nothing', () => {
  const { r, engine } = world();
  const before = snapshot(r);
  assert.throws(() => engine.apply(agent, 'revoke_session', { sessionId: 's1' }), (e) => code('policy_denied')(e) && e.audit.outcome === 'denied');
  assert.throws(() => engine.apply(member1, 'disable_account', { accountId: 'a1', reason: 'x' }), code('policy_denied'));
  assert.equal(snapshot(r), before);
  assert.deepEqual(engine.audit.entries().map((x) => [x.actor, x.outcome]), [['agent:copilot', 'denied'], ['u:one', 'denied']]);
  // Unknown roles grant nothing; unknown actions are rejected and audited.
  assert.throws(() => engine.apply({ id: 'u:x', roles: ['root'] }, 'revoke_session', { sessionId: 's1' }), code('policy_denied'));
  assert.throws(() => engine.apply(admin, 'drop_tables', {}), (e) => code('not_found')(e) && e.audit.outcome === 'rejected');
});

test('actions: ABAC row policy limits members to their own sessions; admins have scope', () => {
  const { r, engine } = world();
  assert.throws(() => engine.apply(member1, 'revoke_session', { sessionId: 's3' }), code('policy_denied'));
  assert.equal(r.getObject('Session', 's3').status, 'active');
  // A member without an accountId attribute matches nothing.
  assert.throws(() => engine.apply({ id: 'u:anon', roles: ['member'] }, 'revoke_session', { sessionId: 's1' }), code('policy_denied'));
  engine.apply(admin, 'revoke_session', { sessionId: 's3' });
  assert.equal(r.getObject('Session', 's3').status, 'revoked');
});

test('actions: column policy denies writes to a governed property', () => {
  const { r } = world();
  const policy = { ...DOMAIN_POLICY, roles: { ...DOMAIN_POLICY.roles, helpdesk: ['action:disable_account', 'scope:any_account'] } };
  const engine = seedDomainActions(new ActionEngine(r, { policy }));
  assert.throws(() => engine.apply({ id: 'u:hd', roles: ['helpdesk'] }, 'disable_account', { accountId: 'a1', reason: 'x' }),
    (e) => code('policy_denied')(e) && /write:Account\.status/.test(e.message) && /write:Session\.status/.test(e.message));
  assert.equal(r.getObject('Account', 'a1').status, 'active');
});

test('actions: parameters are typed; preconditions are enforced', () => {
  const { engine } = world();
  const rej = (params, c) => assert.throws(() => engine.apply(admin, 'revoke_session', params), (e) => code(c)(e) && e.audit.outcome === 'rejected');
  rej({}, 'invalid_parameters');
  rej({ sessionId: 's1', extra: 1 }, 'invalid_parameters');
  rej({ sessionId: 42 }, 'invalid_parameters');
  rej({ sessionId: 's1', reason: 'x'.repeat(501) }, 'invalid_parameters');
  rej({ sessionId: 'nope' }, 'not_found');
  rej({ sessionId: 's4' }, 'precondition_failed'); // already revoked
  assert.throws(() => engine.apply(admin, 'revoke_session', null), code('invalid_parameters'));
  assert.throws(() => engine.apply(admin, 'disable_account', { accountId: 'a1' }), code('invalid_parameters')); // reason required
});

test('actions: dry run returns the plan, validates it, and leaves state and audit untouched', () => {
  const { r, engine } = world();
  const before = snapshot(r);
  const plan = engine.apply(admin, 'disable_account', { accountId: 'a1', reason: 'fraud' }, { dryRun: true });
  assert.equal(plan.outcome, 'planned');
  assert.equal(plan.dryRun, true);
  assert.equal(plan.audit, undefined);
  assert.deepEqual(plan.changes.map((c) => [c.objectType, c.id, Object.keys(c.set)]), [
    ['Account', 'a1', ['status']], ['Session', 's1', ['revokedAt', 'status']], ['Session', 's2', ['revokedAt', 'status']],
  ]); // s4 was already revoked; s3 belongs to a2
  assert.equal(snapshot(r), before);
  assert.equal(engine.audit.length, 0);
  // Denials and invalid plans surface in a dry run too, still without an audit entry.
  assert.throws(() => engine.apply(agent, 'disable_account', { accountId: 'a1', reason: 'x' }, { dryRun: true }), (e) => code('policy_denied')(e) && e.audit === undefined);
  engine.apply(access, 'grant_role', { accountId: 'a1', roleId: 'r_ops' });
  assert.throws(() => engine.apply(access, 'grant_role', { accountId: 'a1', roleId: 'r_ops' }, { dryRun: true }), code('duplicate_link'));
  assert.equal(engine.audit.length, 1);
});

test('actions: disable_account cascades to active sessions; grant_role links and forbids self-grant', () => {
  const { r, engine } = world();
  const res = engine.apply(admin, 'disable_account', { accountId: 'a1', reason: 'fraud' });
  assert.equal(r.getObject('Account', 'a1').status, 'disabled');
  assert.deepEqual(['s1', 's2', 's3', 's4'].map((s) => r.getObject('Session', s).status), ['revoked', 'revoked', 'active', 'revoked']);
  assert.equal(r.getObject('Session', 's4').revokedAt, undefined); // untouched, filter excluded it
  assert.equal(r.computeMetric('active_sessions')[0].value, 1);
  assert.equal(res.audit.changes.length, 3);
  assert.throws(() => engine.apply(admin, 'disable_account', { accountId: 'a1', reason: 'again' }), code('precondition_failed'));
  assert.throws(() => engine.apply(access, 'grant_role', { accountId: 'a1', roleId: 'r_ops' }), code('precondition_failed')); // disabled
  engine.apply(access, 'grant_role', { accountId: 'a9', roleId: 'r_ops' });
  assert.deepEqual(r.listLinks('Account-has-Role').map((l) => [l.source, l.target]), [['a9', 'r_ops']]);
  assert.throws(() => engine.apply(access, 'grant_role', { accountId: 'a2', roleId: 'r_ops' }), (e) => code('policy_denied')(e) && /own Account/.test(e.message));
  assert.equal(r.listLinks('Account-has-Role').length, 1);
});

test('actions: a failing write undoes the writes before it', () => {
  const { r, engine } = world();
  engine.registerActionType({
    name: 'tag_and_grant', objectType: 'Account', targetParam: 'accountId',
    parameters: { accountId: { type: 'objectRef', objectType: 'Account', required: true }, roleId: { type: 'objectRef', objectType: 'Role', required: true } },
    edits: [
      { op: 'set', property: 'status', value: 'locked' },
      { op: 'link', linkType: 'Account-has-Role', source: 'target', target: { param: 'roleId' } },
    ],
  });
  const policy = new Policy(r, { roles: { root: ['*'] } });
  engine.policy = policy;
  r.link('Account-has-Role', 'a1', 'r_ops');
  const before = snapshot(r);
  assert.throws(() => engine.apply({ id: 'u:root', roles: ['root'] }, 'tag_and_grant', { accountId: 'a1', roleId: 'r_ops' }), (e) => code('duplicate_link')(e) && e.audit.outcome === 'rejected');
  assert.equal(r.getObject('Account', 'a1').status, 'active');
  assert.equal(snapshot(r), before);
});

test('audit: entries are immutable and any edit, drop or reorder breaks the chain', () => {
  const { engine } = world();
  engine.apply(member1, 'revoke_session', { sessionId: 's1' });
  assert.throws(() => engine.apply(agent, 'revoke_session', { sessionId: 's2' }));
  engine.apply(admin, 'revoke_session', { sessionId: 's3' });
  const log = engine.audit;
  assert.equal(log.verify().length, 3);
  const list = log.entries();
  assert.ok(list.every(Object.isFrozen));
  assert.throws(() => { list[0].outcome = 'denied'; }, TypeError);
  list.pop(); // a copy: the log is unchanged
  assert.equal(log.length, 3);
  const raw = log.entries().map((e) => JSON.parse(JSON.stringify(e)));
  assert.equal(raw[1].prevHash, raw[0].hash);
  const edited = structuredClone(raw); edited[1].actor = 'someone-else';
  assert.throws(() => verifyAuditChain(edited), (e) => code('invalid_audit')(e) && /hash mismatch/.test(e.message));
  assert.throws(() => verifyAuditChain([raw[0], raw[2]]), code('invalid_audit'));
  assert.throws(() => verifyAuditChain([raw[1], raw[0], raw[2]]), code('invalid_audit'));
  const rehashed = structuredClone(raw); rehashed[1].actor = 'x';
  delete rehashed[1].hash;
  assert.throws(() => verifyAuditChain(rehashed), code('invalid_audit'));
});

test('audit: file-backed log persists, reopens, continues the chain and refuses tampering', () => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-audit-'));
  try {
    const path = join(dir, 'audit.jsonl');
    const { engine } = world({ audit: AuditLog.open(path) });
    engine.apply(member1, 'revoke_session', { sessionId: 's1' });
    assert.throws(() => engine.apply(agent, 'revoke_session', { sessionId: 's2' }));
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
    const reopened = AuditLog.open(path);
    assert.equal(reopened.length, 2);
    assert.equal(reopened.head, engine.audit.head);
    const e3 = reopened.append({ at: T, actor: 'u:sec', roles: [], action: 'revoke_session', outcome: 'denied', reason: 'test' });
    assert.equal(e3.seq, 3);
    assert.equal(e3.prevHash, engine.audit.head);
    assert.equal(AuditLog.open(path).verify().length, 3);

    const lines = readFileSync(path, 'utf8').split('\n');
    writeFileSync(path, lines.join('\n').replace('"u:one"', '"u:two"'));
    assert.throws(() => AuditLog.open(path), code('invalid_audit'));
    writeFileSync(path, [lines[0], lines[2], ''].join('\n'));
    assert.throws(() => AuditLog.open(path), code('invalid_audit'));
    writeFileSync(path, lines.join('\n').slice(0, -10));
    assert.throws(() => AuditLog.open(path), (e) => code('invalid_audit')(e) && /incomplete/.test(e.message));
    writeFileSync(path, lines.join('\n'));
    assert.equal(AuditLog.open(path).length, 3);
    assert.equal(AuditLog.open(join(dir, 'missing.jsonl')).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('policy: column read rules and personal data are redacted for readers without permission', () => {
  const { r } = world();
  const p = new Policy(r, { ...DOMAIN_POLICY, columnRules: [...DOMAIN_POLICY.columnRules, { objectType: 'Account', property: 'lastLoginAt', read: 'read:Account.lastLoginAt' }] });
  const ident = r.getObject('Identity', 'i1');
  assert.deepEqual(Object.keys(p.redact(normalizePrincipal(agent), 'Identity', ident)).sort(), ['createdAt', 'id', 'status']);
  assert.equal(p.redact(normalizePrincipal(admin), 'Identity', ident).displayName, 'Ivan');
  assert.equal(p.canRead(normalizePrincipal(admin), 'Account', 'lastLoginAt'), false);
  assert.equal(p.canRead(normalizePrincipal(agent), 'Account', 'id'), true);
});
