// Governed Action Types for the ontology: declarative edits bound to an
// Object Type, typed parameters, RBAC + ABAC (row- and column-level) policy
// checks, preconditions, dry-run, and an append-only, hash-chained audit log.
//
// An action never runs code supplied in its definition. Its edits are data:
//   { op: 'set', property, value }                    on the target object
//   { op: 'setLinked', linkType, where?, set: {...} } on objects linked from the target
//   { op: 'link' | 'unlink', linkType, source, target } with endpoints 'target' or { param }
// Values are literals, { param: name } or { now: true }.
//
// apply() checks, in order: permission, parameters, target, row policy,
// preconditions, plan, column policy; then writes through the registry's own
// validation. If any write fails, every earlier write is undone. A dry run
// does the same work, returns the plan and undoes it; it writes no audit entry.
// Every non-dry attempt by a valid principal is audited: committed, denied
// or rejected. Zero dependencies; Node >= 20.

import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { OntologyError, canonicalJson, checkPropertyValue, filterMatches } from './registry.mjs';

const fail = (code, msg) => { throw new OntologyError(code, msg); };

const ACTION_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const PARAM_NAME = /^[a-z][A-Za-z0-9_]{0,63}$/;
const PRINCIPAL_ID = /^[A-Za-z0-9_.:@\-]{1,128}$/;
const PERMISSION = /^(\*|[a-z][A-Za-z0-9_.:\-]{0,126}(:\*)?)$/;
const ROLE = /^[a-z][a-z0-9_]{0,63}$/;
const ATTR = /^[a-z][A-Za-z0-9_]{0,63}$/;
export const PARAM_TYPES = Object.freeze(['string', 'integer', 'number', 'boolean', 'timestamp', 'enum', 'objectRef']);
export const AUDIT_GENESIS = '0'.repeat(64);
const MAX_STRING = 1000;

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (o) => (o === undefined ? undefined : JSON.parse(JSON.stringify(o)));
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/** granted covers needed: exact, '*', or 'prefix:*'. */
export function permissionCovers(granted, needed) {
  return granted === needed || granted === '*' || (granted.endsWith(':*') && needed.startsWith(granted.slice(0, -1)));
}

// ---- principals ------------------------------------------------------------

/** { id, roles: [..], attributes: { name: scalar | scalar[] } }; throws invalid_principal. */
export function normalizePrincipal(p) {
  if (!plain(p) || typeof p.id !== 'string' || !PRINCIPAL_ID.test(p.id)) fail('invalid_principal', 'principal needs an id');
  const roles = p.roles ?? [];
  if (!Array.isArray(roles) || !roles.every((r) => typeof r === 'string' && ROLE.test(r))) fail('invalid_principal', `${p.id}: roles must be snake_case names`);
  const attributes = p.attributes ?? {};
  if (!plain(attributes)) fail('invalid_principal', `${p.id}: attributes must be an object`);
  const scalar = (v) => ['string', 'boolean'].includes(typeof v) || (typeof v === 'number' && Number.isFinite(v));
  for (const [k, v] of Object.entries(attributes)) {
    if (!ATTR.test(k) || !(scalar(v) || (Array.isArray(v) && v.every(scalar)))) fail('invalid_principal', `${p.id}: bad attribute ${k}`);
  }
  return deepFreeze({ id: p.id, roles: [...new Set(roles)].sort(), attributes: clone(attributes) });
}

// ---- policy ----------------------------------------------------------------

/**
 * roles:       { role: [permission, ...] }
 * rowRules:    [{ objectType, permission, property, attribute, unlessPermission? }]
 *              a principal using `permission` on an object of objectType must have
 *              attributes[attribute] equal to (or, if an array, containing)
 *              object[property], unless it holds unlessPermission.
 * columnRules: [{ objectType, property, read?, write? }] permission needed to
 *              read / write one property. Properties classified 'personal'
 *              also need 'read:personal' to read.
 */
export class Policy {
  constructor(registry, def = {}) {
    if (!plain(def)) fail('invalid_policy', 'policy must be an object');
    this.registry = registry;
    const roles = def.roles ?? {};
    if (!plain(roles)) fail('invalid_policy', 'roles must be an object');
    this.roles = new Map();
    for (const [r, perms] of Object.entries(roles)) {
      if (!ROLE.test(r)) fail('invalid_policy', `bad role name ${JSON.stringify(r)}`);
      if (!Array.isArray(perms) || !perms.every((x) => typeof x === 'string' && PERMISSION.test(x))) fail('invalid_policy', `${r}: permissions must be strings like action:name`);
      this.roles.set(r, Object.freeze([...new Set(perms)].sort()));
    }
    const perm = (x, where) => (typeof x === 'string' && PERMISSION.test(x) ? x : fail('invalid_policy', `${where}: bad permission ${JSON.stringify(x)}`));
    const prop = (t, p, where) => {
      const ot = registry.objectTypes.get(t) || fail('invalid_policy', `${where}: unknown object type ${JSON.stringify(t)}`);
      if (!ot.properties[p]) fail('invalid_policy', `${where}: ${t} has no property ${JSON.stringify(p)}`);
    };
    this.rowRules = (def.rowRules ?? []).map((r, i) => {
      const where = `rowRules[${i}]`;
      if (!plain(r)) fail('invalid_policy', `${where} must be an object`);
      prop(r.objectType, r.property, where);
      if (typeof r.attribute !== 'string' || !ATTR.test(r.attribute)) fail('invalid_policy', `${where}: bad attribute`);
      return Object.freeze({
        objectType: r.objectType, permission: perm(r.permission, where), property: r.property, attribute: r.attribute,
        ...(r.unlessPermission === undefined ? {} : { unlessPermission: perm(r.unlessPermission, where) }),
      });
    });
    this.columnRules = (def.columnRules ?? []).map((c, i) => {
      const where = `columnRules[${i}]`;
      if (!plain(c)) fail('invalid_policy', `${where} must be an object`);
      prop(c.objectType, c.property, where);
      if (c.read === undefined && c.write === undefined) fail('invalid_policy', `${where}: needs read or write`);
      return Object.freeze({
        objectType: c.objectType, property: c.property,
        ...(c.read === undefined ? {} : { read: perm(c.read, where) }),
        ...(c.write === undefined ? {} : { write: perm(c.write, where) }),
      });
    });
  }

  permissionsOf(principal) {
    const out = new Set();
    for (const r of principal.roles) for (const p of this.roles.get(r) ?? []) out.add(p);
    return out;
  }

  has(principal, needed) {
    for (const g of this.permissionsOf(principal)) if (permissionCovers(g, needed)) return true;
    return false;
  }

  /** Reasons the principal may not use `permission` on this object ([] = allowed). */
  rowDenials(principal, permission, objectType, obj) {
    const out = [];
    for (const r of this.rowRules) {
      if (r.objectType !== objectType || !permissionCovers(r.permission, permission)) continue;
      if (r.unlessPermission && this.has(principal, r.unlessPermission)) continue;
      const a = principal.attributes[r.attribute];
      const v = obj[r.property];
      const ok = v !== undefined && (Array.isArray(a) ? a.includes(v) : a === v);
      if (!ok) out.push(`row policy: ${objectType}.${r.property} must match principal attribute ${r.attribute}`);
    }
    return out;
  }

  /** Reasons the principal may not write these properties ([] = allowed). */
  columnWriteDenials(principal, objectType, props) {
    const out = [];
    for (const c of this.columnRules) {
      if (c.objectType === objectType && c.write && props.includes(c.property) && !this.has(principal, c.write)) {
        out.push(`column policy: writing ${objectType}.${c.property} needs ${c.write}`);
      }
    }
    return out;
  }

  canRead(principal, objectType, property) {
    const ot = this.registry.getObjectType(objectType);
    if (property === ot.primaryKey) return true;
    if (ot.properties[property]?.classification === 'personal' && !this.has(principal, 'read:personal')) return false;
    return this.columnRules.every((c) => !(c.objectType === objectType && c.property === property && c.read) || this.has(principal, c.read));
  }

  /** A copy of obj without the properties this principal may not read. */
  redact(principal, objectType, obj) {
    return Object.fromEntries(Object.entries(obj).filter(([k]) => this.canRead(principal, objectType, k)));
  }
}

// ---- audit log -------------------------------------------------------------

const ENTRY_KEYS = ['seq', 'at', 'actor', 'roles', 'action', 'actionHash', 'outcome', 'target', 'params', 'changes', 'reason', 'prevHash', 'hash'];
const OUTCOMES = ['committed', 'denied', 'rejected'];

function entryHash(e) {
  const { hash, ...body } = e;
  return sha256(canonicalJson(body));
}

/**
 * Throws invalid_audit unless `list` is a well-formed chain: seq 1..n, each
 * prevHash the previous hash (genesis for the first), each hash correct.
 */
export function verifyAuditChain(list) {
  let prev = AUDIT_GENESIS;
  list.forEach((e, i) => {
    if (!plain(e) || Object.keys(e).some((k) => !ENTRY_KEYS.includes(k))) fail('invalid_audit', `audit entry ${i + 1}: bad record`);
    if (e.seq !== i + 1) fail('invalid_audit', `audit entry ${i + 1}: sequence gap or reorder (seq ${e.seq})`);
    if (!OUTCOMES.includes(e.outcome) || typeof e.actor !== 'string' || typeof e.at !== 'string') fail('invalid_audit', `audit entry ${e.seq}: bad fields`);
    if (e.prevHash !== prev) fail('invalid_audit', `audit entry ${e.seq}: chain broken (prevHash)`);
    if (e.hash !== entryHash(e)) fail('invalid_audit', `audit entry ${e.seq}: hash mismatch (edited)`);
    prev = e.hash;
  });
  return { length: list.length, head: prev };
}

/**
 * Append-only audit log. Each entry carries seq, prevHash and the SHA-256 of
 * its canonical body, so editing, dropping or reordering any entry breaks
 * verification. With a path, each entry is appended as one JSON line and
 * fsynced before it is accepted; open() refuses a file whose chain fails.
 */
export class AuditLog {
  #entries = [];
  #path;
  #fsync;

  constructor({ path, fsync = true } = {}) {
    this.#path = path;
    this.#fsync = fsync;
  }

  /** Open (or start) a file-backed log; an existing file must verify. */
  static open(path, opts = {}) {
    const log = new AuditLog({ ...opts, path });
    let text = '';
    try { text = readFileSync(path, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (text && !text.endsWith('\n')) fail('invalid_audit', `${path}: last entry is incomplete`);
    const list = text.split('\n').filter((l, i, a) => !(l === '' && i === a.length - 1)).map((l, i) => {
      try { return JSON.parse(l); } catch { return fail('invalid_audit', `${path}: line ${i + 1} is not JSON`); }
    });
    verifyAuditChain(list);
    log.#entries = list.map(deepFreeze);
    return log;
  }

  get length() { return this.#entries.length; }
  get head() { return this.#entries.length ? this.#entries.at(-1).hash : AUDIT_GENESIS; }
  /** Frozen entries, oldest first (a copy of the list; entries are immutable). */
  entries() { return [...this.#entries]; }
  verify() { return verifyAuditChain(this.#entries); }

  append(record) {
    const body = clone({ ...record, seq: this.#entries.length + 1, prevHash: this.head });
    delete body.hash;
    const entry = { ...body, hash: entryHash(body) };
    if (this.#path) {
      const fd = openSync(this.#path, 'a', 0o600);
      try {
        const buf = Buffer.from(canonicalJson(entry) + '\n', 'utf8');
        let off = 0;
        while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
        if (this.#fsync) fsyncSync(fd);
      } finally { closeSync(fd); }
    }
    this.#entries.push(deepFreeze(entry));
    return this.#entries.at(-1);
  }
}

// ---- action types ----------------------------------------------------------

function normParam(action, name, p, registry) {
  const where = `${action}.${name}`;
  if (!PARAM_NAME.test(name)) fail('invalid_definition', `${where}: parameter names are camelCase identifiers`);
  if (typeof p === 'string') p = { type: p };
  if (!plain(p) || !PARAM_TYPES.includes(p.type)) fail('invalid_definition', `${where}: type must be one of ${PARAM_TYPES.join(', ')}`);
  const out = { type: p.type, required: p.required === true };
  if (p.type === 'enum') {
    if (!Array.isArray(p.values) || !p.values.length || !p.values.every((v) => typeof v === 'string')) fail('invalid_definition', `${where}: enum needs string values`);
    out.values = [...new Set(p.values)];
  }
  if (p.type === 'objectRef') {
    const ot = registry.objectTypes.get(p.objectType) || fail('invalid_definition', `${where}: unknown object type ${JSON.stringify(p.objectType)}`);
    out.objectType = ot.name;
  }
  if (p.type === 'string') {
    const n = p.maxLength ?? MAX_STRING;
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_STRING) fail('invalid_definition', `${where}: maxLength must be 1..${MAX_STRING}`);
    out.maxLength = n;
  }
  if (p.description !== undefined) out.description = String(p.description);
  return out;
}

/** The property-shaped type a parameter carries (objectRef -> the referenced primary key). */
function paramAsProperty(registry, p) {
  if (p.type === 'objectRef') {
    const ot = registry.getObjectType(p.objectType);
    return { type: ot.properties[ot.primaryKey].type };
  }
  return p;
}

export class ActionEngine {
  /**
   * @param {import('./registry.mjs').OntologyRegistry} registry
   * @param {{ policy: Policy | object, audit?: AuditLog }} opts
   */
  constructor(registry, { policy, audit } = {}) {
    this.registry = registry;
    this.policy = policy instanceof Policy ? policy : new Policy(registry, policy ?? {});
    this.audit = audit ?? new AuditLog();
    this.actionTypes = new Map();
    // Lineage of action nodes is derived live from these definitions.
    registry?.lineage?.attachActions?.(this);
  }

  // ---- definitions -------------------------------------------------------

  registerActionType(input) {
    const r = this.registry;
    if (!plain(input)) fail('invalid_definition', 'action type must be an object');
    const { name, objectType } = input;
    if (typeof name !== 'string' || !ACTION_NAME.test(name)) fail('invalid_definition', `action names are snake_case: ${JSON.stringify(name)}`);
    const ot = r.objectTypes.get(objectType) || fail('invalid_definition', `${name}: unknown object type ${JSON.stringify(objectType)}`);
    if (ot.deprecated) fail('deprecated', `${name}: object type ${objectType} is deprecated`);
    if (!plain(input.parameters)) fail('invalid_definition', `${name}: parameters are required`);
    const parameters = {};
    for (const k of Object.keys(input.parameters).sort()) parameters[k] = normParam(name, k, input.parameters[k], r);
    const tp = parameters[input.targetParam];
    if (!tp || tp.type !== 'objectRef' || tp.objectType !== objectType) fail('invalid_definition', `${name}: targetParam must name an objectRef parameter of type ${objectType}`);
    tp.required = true;

    const value = (v, prop, where) => {
      if (plain(v) && 'param' in v) {
        if (Object.keys(v).length !== 1) fail('invalid_definition', `${where}: { param } takes nothing else`);
        const p = parameters[v.param] || fail('invalid_definition', `${where}: unknown parameter ${JSON.stringify(v.param)}`);
        const pp = paramAsProperty(r, p);
        if (pp.type !== prop.type) fail('invalid_definition', `${where}: parameter ${v.param} is ${p.type}, property is ${prop.type}`);
        if (prop.type === 'enum' && !p.values.every((x) => prop.values.includes(x))) fail('invalid_definition', `${where}: parameter ${v.param} allows values outside the property's enum`);
        return { param: v.param };
      }
      if (plain(v) && 'now' in v) {
        if (v.now !== true || Object.keys(v).length !== 1) fail('invalid_definition', `${where}: use { now: true }`);
        if (prop.type !== 'timestamp') fail('invalid_definition', `${where}: { now } needs a timestamp property`);
        return { now: true };
      }
      try { checkPropertyValue(where, prop, v); } catch (e) { fail('invalid_definition', e.message); }
      return clone(v);
    };
    const setMap = (typeName, set, where) => {
      const t = r.getObjectType(typeName);
      if (!plain(set) || !Object.keys(set).length) fail('invalid_definition', `${where}: set needs at least one property`);
      const out = {};
      for (const k of Object.keys(set).sort()) {
        const prop = t.properties[k] || fail('invalid_definition', `${where}: ${typeName} has no property ${JSON.stringify(k)}`);
        if (k === t.primaryKey) fail('invalid_definition', `${where}: the primary key cannot be edited`);
        out[k] = value(set[k], prop, `${where}.${k}`);
      }
      return out;
    };
    const endpoint = (e, type, where) => {
      if (e === 'target') {
        if (type !== objectType) fail('invalid_definition', `${where}: target is ${objectType}, link side needs ${type}`);
        return 'target';
      }
      if (plain(e) && Object.keys(e).length === 1 && typeof e.param === 'string') {
        const p = parameters[e.param] || fail('invalid_definition', `${where}: unknown parameter ${JSON.stringify(e.param)}`);
        if (p.type !== 'objectRef' || p.objectType !== type) fail('invalid_definition', `${where}: parameter ${e.param} must be an objectRef to ${type}`);
        if (!p.required) fail('invalid_definition', `${where}: link endpoint parameter ${e.param} must be required`);
        return { param: e.param };
      }
      return fail('invalid_definition', `${where}: endpoint must be 'target' or { param }`);
    };

    if (!Array.isArray(input.edits) || !input.edits.length) fail('invalid_definition', `${name}: edits are required`);
    const edits = input.edits.map((e, i) => {
      const where = `${name}.edits[${i}]`;
      if (!plain(e)) fail('invalid_definition', `${where} must be an object`);
      switch (e.op) {
        case 'set':
          if (Object.keys(e).some((k) => !['op', 'property', 'value'].includes(k))) fail('invalid_definition', `${where}: unexpected keys`);
          return { op: 'set', ...Object.entries(setMap(objectType, { [e.property]: e.value }, where)).map(([property, v]) => ({ property, value: v }))[0] };
        case 'setLinked': {
          const lt = r.linkTypes.get(e.linkType) || fail('invalid_definition', `${where}: unknown link type ${JSON.stringify(e.linkType)}`);
          if (lt.sourceType !== objectType) fail('invalid_definition', `${where}: ${lt.name} does not start at ${objectType}`);
          return { op: 'setLinked', linkType: lt.name, where: r.normalizeFilter(lt.targetType, e.where, where), set: setMap(lt.targetType, e.set, where) };
        }
        case 'link':
        case 'unlink': {
          const lt = r.linkTypes.get(e.linkType) || fail('invalid_definition', `${where}: unknown link type ${JSON.stringify(e.linkType)}`);
          return { op: e.op, linkType: lt.name, source: endpoint(e.source, lt.sourceType, `${where}.source`), target: endpoint(e.target, lt.targetType, `${where}.target`) };
        }
        default:
          return fail('invalid_definition', `${where}: op must be set, setLinked, link or unlink`);
      }
    });
    const permission = input.permission ?? `action:${name}`;
    if (typeof permission !== 'string' || !PERMISSION.test(permission) || permission.includes('*')) fail('invalid_definition', `${name}: bad permission`);
    const body = {
      name,
      objectType,
      description: input.description === undefined ? undefined : String(input.description),
      targetParam: input.targetParam,
      parameters,
      preconditions: r.normalizeFilter(objectType, input.preconditions, `${name}.preconditions`),
      edits,
      permission,
      forbidSelf: input.forbidSelf === undefined ? undefined : (plain(input.forbidSelf) && typeof input.forbidSelf.attribute === 'string' && ATTR.test(input.forbidSelf.attribute)
        ? { attribute: input.forbidSelf.attribute } : fail('invalid_definition', `${name}: forbidSelf is { attribute }`)),
    };
    const hash = sha256(canonicalJson(body));
    const prev = this.actionTypes.get(name);
    if (prev?.hash === hash) return prev;
    const def = deepFreeze({ ...clone(body), version: (prev?.version ?? 0) + 1, hash });
    this.actionTypes.set(name, def);
    return def;
  }

  getActionType(name) {
    return this.actionTypes.get(name) || fail('not_found', `action type not found: ${name}`);
  }

  listActionTypes() {
    return [...this.actionTypes.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  // ---- execution ---------------------------------------------------------

  #validateParams(def, params) {
    const r = this.registry;
    if (!plain(params)) fail('invalid_parameters', `${def.name}: parameters must be an object`);
    for (const k of Object.keys(params)) if (!def.parameters[k]) fail('invalid_parameters', `${def.name}: unknown parameter ${k}`);
    const out = {};
    for (const [k, p] of Object.entries(def.parameters)) {
      const v = params[k];
      if (v === undefined || v === null) {
        if (p.required) fail('invalid_parameters', `${def.name}: ${k} is required`);
        continue;
      }
      try { checkPropertyValue(`${def.name}.${k}`, paramAsProperty(r, p), v); } catch (e) { fail('invalid_parameters', e.message); }
      if (p.type === 'string' && v.length > p.maxLength) fail('invalid_parameters', `${def.name}.${k}: longer than ${p.maxLength}`);
      if (p.type === 'objectRef' && !r.getObject(p.objectType, v)) fail('not_found', `${def.name}.${k}: ${p.objectType} ${v} not found`);
      out[k] = v;
    }
    return out;
  }

  /** The planned changes, before any write. */
  #plan(def, params, targetId, at) {
    const r = this.registry;
    const val = (v) => (plain(v) && 'param' in v ? params[v.param] : plain(v) && v.now ? at : v);
    const end = (e) => (e === 'target' ? targetId : params[e.param]);
    const updates = new Map(); // "Type\0id" -> { objectType, id, set }
    const upd = (objectType, id, set) => {
      const k = JSON.stringify([objectType, id]);
      if (!updates.has(k)) updates.set(k, { kind: 'update', objectType, id, set: {} });
      Object.assign(updates.get(k).set, set);
    };
    const linkOps = [];
    for (const e of def.edits) {
      if (e.op === 'set') upd(def.objectType, targetId, { [e.property]: val(e.value) });
      else if (e.op === 'setLinked') {
        const lt = r.getLinkType(e.linkType);
        for (const l of r.listLinks(e.linkType)) {
          if (l.source !== targetId) continue;
          const o = r.getObject(lt.targetType, l.target);
          if (o && e.where.every((f) => filterMatches(o, f))) upd(lt.targetType, l.target, Object.fromEntries(Object.entries(e.set).map(([k, v]) => [k, val(v)])));
        }
      } else linkOps.push({ kind: e.op, linkType: e.linkType, source: end(e.source), target: end(e.target) });
    }
    const changes = [];
    for (const u of updates.values()) {
      const before = r.getObject(u.objectType, u.id);
      const diff = {};
      for (const [k, v] of Object.entries(u.set)) if (before[k] !== v) diff[k] = { from: before[k] ?? null, to: v };
      if (Object.keys(diff).length) changes.push({ kind: 'update', objectType: u.objectType, id: u.id, set: diff });
    }
    return [...changes, ...linkOps];
  }

  /** Apply changes through the registry; on any failure undo what was done and rethrow. */
  #write(changes) {
    const r = this.registry;
    const undo = [];
    try {
      for (const c of changes) {
        if (c.kind === 'update') {
          const before = r.getObject(c.objectType, c.id);
          const after = { ...before };
          for (const [k, { to }] of Object.entries(c.set)) after[k] = to;
          r.putObject(c.objectType, after);
          undo.push(() => r.putObject(c.objectType, before));
        } else if (c.kind === 'link') {
          r.link(c.linkType, c.source, c.target);
          undo.push(() => r.unlink(c.linkType, c.source, c.target));
        } else {
          const edge = r.links.get(c.linkType)?.get(JSON.stringify([c.source, c.target]));
          r.unlink(c.linkType, c.source, c.target);
          undo.push(() => r.restoreLink(c.linkType, edge));
        }
      }
    } catch (e) {
      for (const u of undo.reverse()) u();
      throw e;
    }
    return () => { for (const u of undo.reverse()) u(); };
  }

  /**
   * Run (or with dryRun, plan) an action for a principal.
   * Returns { action, version, dryRun, outcome: 'planned'|'committed', target, changes, audit? }.
   * Throws OntologyError: policy_denied, invalid_parameters, not_found,
   * precondition_failed, or the registry's own validation codes.
   */
  apply(principalInput, actionName, params = {}, { dryRun = false } = {}) {
    const principal = normalizePrincipal(principalInput);
    const r = this.registry;
    const base = { at: r.now(), actor: principal.id, roles: principal.roles, action: String(actionName).slice(0, 64) };
    const record = (outcome, extra) => (dryRun ? undefined : this.audit.append({ ...base, outcome, ...extra }));
    let def, valid, target;
    try {
      def = this.getActionType(actionName);
      base.actionHash = def.hash;
      if (!this.policy.has(principal, def.permission)) fail('policy_denied', `${principal.id} lacks ${def.permission}`);
      valid = this.#validateParams(def, params);
      target = { objectType: def.objectType, id: valid[def.targetParam] };
      const obj = r.getObject(def.objectType, target.id);
      const rows = this.policy.rowDenials(principal, def.permission, def.objectType, obj);
      if (def.forbidSelf) {
        const a = principal.attributes[def.forbidSelf.attribute];
        if (a !== undefined && (Array.isArray(a) ? a.includes(target.id) : a === target.id)) rows.push(`${def.name} cannot target the principal's own ${def.objectType}`);
      }
      if (rows.length) fail('policy_denied', rows.join('; '));
      const unmet = def.preconditions.filter((f) => !filterMatches(obj, f));
      if (unmet.length) fail('precondition_failed', `${def.name}: ${unmet.map((f) => `${def.objectType}.${f.property} ${f.op} ${JSON.stringify(f.value)}`).join(', ')} not met`);
      const changes = this.#plan(def, valid, target.id, base.at);
      const cols = changes.filter((c) => c.kind === 'update').flatMap((c) => this.policy.columnWriteDenials(principal, c.objectType, Object.keys(c.set)));
      if (cols.length) fail('policy_denied', [...new Set(cols)].join('; '));
      const undo = this.#write(changes);
      if (dryRun) undo();
      const result = clone({ action: def.name, version: def.version, dryRun, outcome: dryRun ? 'planned' : 'committed', target, changes });
      if (!dryRun) result.audit = record('committed', { target, params: valid, changes });
      return deepFreeze(result);
    } catch (e) {
      if (e instanceof OntologyError) {
        const outcome = e.code === 'policy_denied' ? 'denied' : 'rejected';
        e.audit = record(outcome, { ...(target ? { target } : {}), ...(valid ? { params: valid } : {}), reason: `${e.code}: ${e.message}`.slice(0, 500) });
      }
      throw e;
    }
  }
}
