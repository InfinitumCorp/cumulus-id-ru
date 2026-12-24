// Ontology registry: typed Object Types, Link Types and governed Metric
// definitions (Unity Catalog / Unity Ontology style), plus validated object
// and link writes and metric evaluation over the stored objects.
// Zero dependencies; Node >= 20.

import { LineageGraph, _setErrorClass } from './lineage.mjs';

const TYPE_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/;
const PROP_NAME = /^[a-z][A-Za-z0-9_]{0,63}$/;
const LINK_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
const METRIC_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const TAG = /^[a-z0-9][a-z0-9:_.-]{0,63}$/;
const ISO_TS = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

// The ontology describes secrets; it never stores them. A property whose
// name looks like secret material is refused on every object type.
const SECRET_NAME = /(password|passwd|passphrase|secret|private_?key|privkey|token|mnemonic|seed_?phrase|otp_?seed|signing_?key|api_?key)/i;

export const PROPERTY_TYPES = Object.freeze(['string', 'integer', 'number', 'boolean', 'timestamp', 'enum']);
export const CARDINALITIES = Object.freeze(['one-to-one', 'one-to-many', 'many-to-one', 'many-to-many']);
export const AGGREGATIONS = Object.freeze(['count', 'count_distinct', 'sum', 'avg', 'min', 'max']);
export const FILTER_OPS = Object.freeze(['eq', 'ne', 'in', 'gt', 'gte', 'lt', 'lte', 'exists']);

export class OntologyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OntologyError';
    this.code = code;
  }
}

const fail = (code, msg) => { throw new OntologyError(code, msg); };
_setErrorClass(OntologyError);

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

const clone = (o) => (o === undefined ? undefined : JSON.parse(JSON.stringify(o)));

// Canonical JSON (sorted keys) so equal definitions compare equal.
export function canonicalJson(v) {
  if (Array.isArray(v)) return '[' + v.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

function plainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normTags(tags, where) {
  if (tags === undefined) return [];
  if (!Array.isArray(tags)) fail('invalid_definition', `${where}: tags must be an array`);
  for (const t of tags) if (typeof t !== 'string' || !TAG.test(t)) fail('invalid_definition', `${where}: bad tag ${JSON.stringify(t)}`);
  return [...new Set(tags)].sort();
}

function normMetadata(m, where) {
  if (m === undefined) return {};
  if (!plainObject(m)) fail('invalid_definition', `${where}: metadata must be an object`);
  for (const [k, v] of Object.entries(m)) {
    if (!['string', 'number', 'boolean'].includes(typeof v) || (typeof v === 'number' && !Number.isFinite(v))) fail('invalid_definition', `${where}: metadata.${k} must be a string, finite number or boolean`);
  }
  return clone(m);
}

function normProperty(typeName, name, p) {
  const where = `${typeName}.${name}`;
  if (!PROP_NAME.test(name)) fail('invalid_definition', `${where}: property names are camelCase identifiers`);
  if (SECRET_NAME.test(name)) fail('secret_property', `${where}: the ontology must not hold secret material`);
  if (typeof p === 'string') p = { type: p };
  if (!plainObject(p)) fail('invalid_definition', `${where}: property must be a type name or an object`);
  if (!PROPERTY_TYPES.includes(p.type)) fail('invalid_definition', `${where}: unknown type ${JSON.stringify(p.type)}`);
  if (p.classification === 'secret') fail('secret_property', `${where}: properties classified secret are not allowed`);
  const out = { type: p.type, required: p.required === true };
  if (p.type === 'enum') {
    if (!Array.isArray(p.values) || p.values.length === 0 || !p.values.every((v) => typeof v === 'string')) {
      fail('invalid_definition', `${where}: enum needs a non-empty list of string values`);
    }
    out.values = [...new Set(p.values)];
  } else if (p.values !== undefined) fail('invalid_definition', `${where}: values only apply to enum`);
  if (p.description !== undefined) out.description = String(p.description);
  if (p.classification !== undefined) {
    if (!['public', 'internal', 'personal'].includes(p.classification)) fail('invalid_definition', `${where}: classification must be public, internal or personal`);
    out.classification = p.classification;
  }
  return out;
}

/** Throws invalid_object unless v fits property definition prop. */
export function checkPropertyValue(where, prop, v) { checkValue(where, prop, v); }

function checkValue(where, prop, v) {
  switch (prop.type) {
    case 'string': if (typeof v !== 'string') fail('invalid_object', `${where}: expected string`); break;
    case 'integer': if (!Number.isSafeInteger(v)) fail('invalid_object', `${where}: expected integer`); break;
    case 'number': if (typeof v !== 'number' || !Number.isFinite(v)) fail('invalid_object', `${where}: expected finite number`); break;
    case 'boolean': if (typeof v !== 'boolean') fail('invalid_object', `${where}: expected boolean`); break;
    case 'timestamp':
      if (!validTimestamp(v)) fail('invalid_object', `${where}: expected ISO-8601 timestamp`);
      break;
    case 'enum': if (!prop.values.includes(v)) fail('invalid_object', `${where}: expected one of ${prop.values.join(', ')}`); break;
    default: fail('invalid_object', `${where}: unknown type`);
  }
}

/** True for a well-formed ISO-8601 timestamp whose calendar date really exists (rejects e.g. Feb 31). */
function validTimestamp(v) {
  if (typeof v !== 'string' || !ISO_TS.test(v) || Number.isNaN(Date.parse(v))) return false;
  const [y, m, d] = v.slice(0, 10).split('-').map(Number);
  const dim = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
  return m >= 1 && m <= 12 && d >= 1 && d <= dim;
}

function cmp(a, b, temporal = true) {
  if (typeof a === 'string' && typeof b === 'string') {
    if (temporal && validTimestamp(a) && validTimestamp(b)) {
      const d = Date.parse(a) - Date.parse(b);
      if (d !== 0) return d;
      // Date.parse truncates to milliseconds; break ties on the sub-millisecond digits.
      const sub = (t) => ((/\.(\d+)/.exec(t) || [])[1] || '').padEnd(9, '0').slice(3);
      const sa = sub(a), sb = sub(b);
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return a - b;
}

/** Canonical key for an instant: epoch ms plus sub-millisecond digits. */
function instantKey(t) {
  return `${Date.parse(t)}.${((/\.(\d+)/.exec(t) || [])[1] || '').padEnd(9, '0').slice(3)}`;
}

/** Equality for filters: timestamp-typed values are equal when they are the same instant. */
function same(a, b, f) {
  if (a === b) return true;
  return f.temporal !== false && typeof a === 'string' && typeof b === 'string' && validTimestamp(a) && validTimestamp(b) && cmp(a, b) === 0;
}

/** True if obj satisfies one normalised filter clause (see normalizeFilter). */
export function filterMatches(obj, f) {
  const v = obj[f.property];
  switch (f.op) {
    case 'exists': return f.value === false ? v === undefined : v !== undefined;
    case 'eq': return same(v, f.value, f);
    case 'ne': return !same(v, f.value, f);
    case 'in': return f.value.some((x) => same(v, x, f));
    case 'gt': return v !== undefined && cmp(v, f.value, f.temporal !== false) > 0;
    case 'gte': return v !== undefined && cmp(v, f.value, f.temporal !== false) >= 0;
    case 'lt': return v !== undefined && cmp(v, f.value, f.temporal !== false) < 0;
    case 'lte': return v !== undefined && cmp(v, f.value, f.temporal !== false) <= 0;
    default: return false;
  }
}

export class OntologyRegistry {
  /** @param {{ now?: () => string }} [opts] now() returns an ISO timestamp (injectable for tests). */
  constructor(opts = {}) {
    this.now = opts.now || (() => new Date().toISOString());
    this.objectTypes = new Map();
    this.linkTypes = new Map();
    this.metrics = new Map();
    this.history = []; // { kind, name, version, at, change }
    this.objects = new Map(); // type -> Map<pk, object>
    this.links = new Map(); // linkType -> Map<"src\u0000tgt", {source, target, createdAt}>
    this.lineage = new LineageGraph(this);
    // Bumped on every object or link write; query indexes are rebuilt when it moves.
    this.revision = 0;
  }

  #record(kind, name, version, change) {
    this.history.push(deepFreeze({ kind, name, version, at: this.now(), change }));
  }

  #upsert(map, kind, name, body) {
    const prev = map.get(name);
    if (prev) {
      const { version, createdAt, updatedAt, ...prevBody } = prev;
      if (canonicalJson(prevBody) === canonicalJson(body)) return prev;
      const def = deepFreeze({ ...body, version: version + 1, createdAt, updatedAt: this.now() });
      map.set(name, def);
      this.#record(kind, name, def.version, 'updated');
      return def;
    }
    const at = this.now();
    const def = deepFreeze({ ...body, version: 1, createdAt: at, updatedAt: at });
    map.set(name, def);
    this.#record(kind, name, 1, 'created');
    return def;
  }

  // ---- Object Types -------------------------------------------------------

  registerObjectType(input) {
    if (!plainObject(input)) fail('invalid_definition', 'object type must be an object');
    const { name, primaryKey } = input;
    if (typeof name !== 'string' || !TYPE_NAME.test(name)) fail('invalid_definition', `object type name must be PascalCase: ${JSON.stringify(name)}`);
    if (!plainObject(input.properties) || Object.keys(input.properties).length === 0) fail('invalid_definition', `${name}: properties are required`);
    const properties = {};
    for (const k of Object.keys(input.properties).sort()) properties[k] = normProperty(name, k, input.properties[k]);
    const pk = properties[primaryKey];
    if (!pk) fail('invalid_definition', `${name}: primaryKey ${JSON.stringify(primaryKey)} is not a property`);
    if (pk.type !== 'string' && pk.type !== 'integer') fail('invalid_definition', `${name}: primary key must be string or integer`);
    pk.required = true;
    const prev = this.objectTypes.get(name);
    if (prev) {
      if (prev.primaryKey !== primaryKey) fail('incompatible_change', `${name}: the primary key cannot change`);
      for (const k of Object.keys(prev.properties)) {
        if (!properties[k] && this.lineage.references(name, k)) fail('incompatible_change', `${name}.${k}: lineage edges reference this property; remove them first`);
        if (!properties[k]) {
          for (const m of this.metrics.values()) {
            if (m.objectType === name && (m.property === k || m.filter.some((f) => f.property === k))) fail('incompatible_change', `${name}.${k}: metric ${m.name} uses this property`);
          }
        }
      }
      const stored = this.objects.get(name);
      for (const [k, p] of Object.entries(prev.properties)) {
        const np = properties[k];
        if (stored.size && (!np || np.type !== p.type)) fail('incompatible_change', `${name}.${k}: cannot drop or retype a property while objects exist`);
      }
      if (stored.size) {
        for (const [k, p] of Object.entries(properties)) {
          if (p.required && !prev.properties[k]?.required) {
            for (const o of stored.values()) if (o[k] === undefined) fail('incompatible_change', `${name}.${k}: stored objects lack this newly required property`);
          }
          if (p.type === 'enum' && prev.properties[k]?.type === 'enum') {
            for (const o of stored.values()) if (o[k] !== undefined && !p.values.includes(o[k])) fail('incompatible_change', `${name}.${k}: stored value ${o[k]} would leave the enum`);
          }
        }
      }
    }
    const body = {
      name,
      primaryKey,
      description: input.description === undefined ? undefined : String(input.description),
      properties,
      tags: normTags(input.tags, name),
      metadata: normMetadata(input.metadata, name),
      deprecated: prev?.deprecated,
    };
    const def = this.#upsert(this.objectTypes, 'objectType', name, body);
    if (!this.objects.has(name)) this.objects.set(name, new Map());
    return def;
  }

  getObjectType(name) {
    return this.objectTypes.get(name) || fail('not_found', `object type not found: ${name}`);
  }

  deprecateObjectType(name, reason) {
    const t = this.getObjectType(name);
    if (typeof reason !== 'string' || !reason.trim()) fail('invalid_definition', 'deprecation needs a reason');
    const { version, createdAt, updatedAt, ...body } = t;
    return this.#upsert(this.objectTypes, 'objectType', name, { ...clone(body), deprecated: { reason, at: this.now() } });
  }

  // ---- Link Types ---------------------------------------------------------

  registerLinkType(input) {
    if (!plainObject(input)) fail('invalid_definition', 'link type must be an object');
    const { name, sourceType, targetType } = input;
    if (typeof name !== 'string' || !LINK_NAME.test(name)) fail('invalid_definition', `bad link type name: ${JSON.stringify(name)}`);
    for (const t of [sourceType, targetType]) {
      const ot = this.objectTypes.get(t) || fail('invalid_definition', `${name}: unknown object type ${JSON.stringify(t)}`);
      if (ot.deprecated) fail('deprecated', `${name}: object type ${t} is deprecated`);
    }
    const cardinality = input.cardinality ?? 'many-to-many';
    if (!CARDINALITIES.includes(cardinality)) fail('invalid_definition', `${name}: cardinality must be one of ${CARDINALITIES.join(', ')}`);
    const prev = this.linkTypes.get(name);
    if (prev && (prev.sourceType !== sourceType || prev.targetType !== targetType)) fail('incompatible_change', `${name}: source and target types cannot change`);
    const body = {
      name,
      sourceType,
      targetType,
      cardinality,
      directional: input.directional !== false,
      description: input.description === undefined ? undefined : String(input.description),
      tags: normTags(input.tags, name),
    };
    if (prev && this.links.get(name)?.size && prev.cardinality !== cardinality) {
      // Tightening cardinality must still hold for the links already stored.
      const probe = { ...body };
      this.#checkCardinality(probe, [...this.links.get(name).values()]);
    }
    const def = this.#upsert(this.linkTypes, 'linkType', name, body);
    if (!this.links.has(name)) this.links.set(name, new Map());
    return def;
  }

  getLinkType(name) {
    return this.linkTypes.get(name) || fail('not_found', `link type not found: ${name}`);
  }

  #checkCardinality(lt, edges) {
    const srcOnce = lt.cardinality === 'one-to-one' || lt.cardinality === 'many-to-one';
    const tgtOnce = lt.cardinality === 'one-to-one' || lt.cardinality === 'one-to-many';
    const s = new Set(), t = new Set();
    for (const e of edges) {
      if (srcOnce) { if (s.has(e.source)) fail('cardinality', `${lt.name} (${lt.cardinality}): ${lt.sourceType} ${e.source} already has a ${lt.targetType}`); s.add(e.source); }
      if (tgtOnce) { if (t.has(e.target)) fail('cardinality', `${lt.name} (${lt.cardinality}): ${lt.targetType} ${e.target} already has a ${lt.sourceType}`); t.add(e.target); }
    }
  }

  // ---- Metrics ------------------------------------------------------------

  registerMetric(input) {
    if (!plainObject(input)) fail('invalid_definition', 'metric must be an object');
    const { name, objectType, aggregation } = input;
    if (typeof name !== 'string' || !METRIC_NAME.test(name)) fail('invalid_definition', `metric names are snake_case: ${JSON.stringify(name)}`);
    const ot = this.objectTypes.get(objectType) || fail('invalid_definition', `${name}: unknown object type ${JSON.stringify(objectType)}`);
    if (ot.deprecated) fail('deprecated', `${name}: object type ${objectType} is deprecated`);
    if (!AGGREGATIONS.includes(aggregation)) fail('invalid_definition', `${name}: aggregation must be one of ${AGGREGATIONS.join(', ')}`);
    let property;
    if (aggregation !== 'count') {
      property = input.property;
      const p = ot.properties[property] || fail('invalid_definition', `${name}: ${objectType} has no property ${JSON.stringify(property)}`);
      if (['sum', 'avg'].includes(aggregation) && !['integer', 'number'].includes(p.type)) fail('invalid_definition', `${name}: ${aggregation} needs a numeric property`);
      if (['min', 'max'].includes(aggregation) && !['integer', 'number', 'timestamp'].includes(p.type)) fail('invalid_definition', `${name}: ${aggregation} needs a numeric or timestamp property`);
    } else if (input.property !== undefined) fail('invalid_definition', `${name}: count takes no property`);
    const filter = this.#normFilter(name, ot, input.filter);
    const body = {
      name,
      description: input.description === undefined ? undefined : String(input.description),
      objectType,
      aggregation,
      property,
      filter,
      unit: input.unit === undefined ? undefined : String(input.unit),
      tags: normTags(input.tags, name),
    };
    return this.#upsert(this.metrics, 'metric', name, body);
  }

  #normFilter(where, ot, filter) {
    if (filter === undefined) return [];
    if (!Array.isArray(filter)) fail('invalid_definition', `${where}: filter must be an array`);
    return filter.map((f) => {
      if (!plainObject(f)) fail('invalid_definition', `${where}: each filter is an object`);
      const p = ot.properties[f.property] || fail('invalid_definition', `${where}: ${ot.name} has no property ${JSON.stringify(f.property)}`);
      if (!FILTER_OPS.includes(f.op)) fail('invalid_definition', `${where}: unknown filter op ${JSON.stringify(f.op)}`);
      if (f.op === 'exists') {
        if (f.value !== undefined && typeof f.value !== 'boolean') fail('invalid_definition', `${where}: exists takes true/false`);
        return { property: f.property, op: 'exists', value: f.value !== false };
      }
      const vals = f.op === 'in' ? f.value : [f.value];
      if (!Array.isArray(vals) || vals.length === 0) fail('invalid_definition', `${where}: in needs a non-empty array`);
      for (const v of vals) checkValue(`${where}: filter ${f.property}`, p, v);
      if (['gt', 'gte', 'lt', 'lte'].includes(f.op) && !['integer', 'number', 'timestamp', 'string'].includes(p.type)) fail('invalid_definition', `${where}: ${f.op} needs an ordered property`);
      return p.type === 'string' ? { property: f.property, op: f.op, value: clone(f.value), temporal: false } : { property: f.property, op: f.op, value: clone(f.value) };
    });
  }

  /** Validate and normalise a filter over an object type's properties. */
  normalizeFilter(objectTypeName, filter, where = objectTypeName) {
    return this.#normFilter(where, this.getObjectType(objectTypeName), filter);
  }

  getMetric(name) {
    return this.metrics.get(name) || fail('not_found', `metric not found: ${name}`);
  }

  /**
   * Evaluate a governed metric. groupBy names properties of the metric's
   * object type; the result is [{ group: {...}, value }] sorted by group.
   * filter narrows (never widens) the canonical filter; where(obj) is an
   * extra row predicate (row-level security in the query engine).
   */
  computeMetric(name, { groupBy = [], filter, where } = {}) {
    if (where !== undefined && typeof where !== 'function') fail('invalid_query', `${name}: where must be a function`);
    const m = this.getMetric(name);
    const ot = this.getObjectType(m.objectType);
    for (const g of groupBy) if (!ot.properties[g]) fail('invalid_query', `${name}: cannot group by unknown property ${g}`);
    const filters = [...m.filter, ...this.#normFilter(name, ot, filter)];
    const groups = new Map();
    for (const o of this.objects.get(m.objectType).values()) {
      if (!filters.every((f) => filterMatches(o, f))) continue;
      if (where && !where(o)) continue;
      const key = groupBy.map((g) => o[g] ?? null);
      // Timestamps group by instant, so equal instants in different UTC offsets share a group.
      const k = JSON.stringify(key.map((v, i) => (ot.properties[groupBy[i]].type === 'timestamp' && validTimestamp(v) ? instantKey(v) : v)));
      if (!groups.has(k)) groups.set(k, { key, rows: [] });
      groups.get(k).rows.push(o);
    }
    if (groupBy.length === 0 && groups.size === 0) groups.set('[]', { key: [], rows: [] });
    const out = [];
    for (const { key, rows } of groups.values()) {
      out.push({ group: Object.fromEntries(groupBy.map((g, i) => [g, key[i]])), value: aggregate(m, ot, rows) });
    }
    // Order groups by typed value (numbers numerically, timestamps chronologically, nulls last).
    const types = groupBy.map((g) => ot.properties[g].type);
    const order = (x, y, t) => {
      if (x === y) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      if (typeof x === 'string' && typeof y === 'string') return cmp(x, y, t === 'timestamp');
      return typeof x === 'boolean' ? Number(x) - Number(y) : x - y;
    };
    return out.sort((a, b) => {
      for (let i = 0; i < groupBy.length; i++) {
        const d = order(a.group[groupBy[i]], b.group[groupBy[i]], types[i]);
        if (d !== 0) return d;
      }
      return 0;
    });
  }

  // ---- Objects ------------------------------------------------------------

  validateObject(typeName, obj) {
    const ot = this.getObjectType(typeName);
    if (!plainObject(obj)) fail('invalid_object', `${typeName}: object expected`);
    for (const k of Object.keys(obj)) if (!ot.properties[k]) fail('invalid_object', `${typeName}.${k}: not in schema v${ot.version}`);
    for (const [k, p] of Object.entries(ot.properties)) {
      if (obj[k] === undefined || obj[k] === null) {
        if (p.required) fail('invalid_object', `${typeName}.${k}: required`);
        continue;
      }
      checkValue(`${typeName}.${k}`, p, obj[k]);
    }
    return ot;
  }

  putObject(typeName, obj) {
    const ot = this.validateObject(typeName, obj);
    const stored = deepFreeze(Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null && v !== undefined)));
    this.objects.get(typeName).set(stored[ot.primaryKey], stored);
    this.revision++;
    return stored;
  }

  getObject(typeName, id) {
    this.getObjectType(typeName);
    return this.objects.get(typeName).get(id) ?? null;
  }

  listObjects(typeName) {
    this.getObjectType(typeName);
    return [...this.objects.get(typeName).values()];
  }

  /** Delete an object and every link touching it. Returns the removed link count. */
  deleteObject(typeName, id) {
    this.getObjectType(typeName);
    if (!this.objects.get(typeName).delete(id)) fail('not_found', `${typeName} ${id} not found`);
    this.revision++;
    let removed = 0;
    for (const [ln, edges] of this.links) {
      const lt = this.linkTypes.get(ln);
      for (const [k, e] of edges) {
        if ((lt.sourceType === typeName && e.source === id) || (lt.targetType === typeName && e.target === id)) { edges.delete(k); removed++; }
      }
    }
    return removed;
  }

  // ---- Links --------------------------------------------------------------

  link(linkTypeName, source, target) {
    const lt = this.getLinkType(linkTypeName);
    if (!this.objects.get(lt.sourceType).has(source)) fail('not_found', `${linkTypeName}: ${lt.sourceType} ${source} not found`);
    if (!this.objects.get(lt.targetType).has(target)) fail('not_found', `${linkTypeName}: ${lt.targetType} ${target} not found`);
    const edges = this.links.get(linkTypeName);
    const k = JSON.stringify([source, target]);
    if (edges.has(k)) fail('duplicate_link', `${linkTypeName}: ${source} -> ${target} already exists`);
    const e = deepFreeze({ source, target, createdAt: this.now() });
    this.#checkCardinality(lt, [...edges.values(), e]);
    edges.set(k, e);
    this.revision++;
    return e;
  }

  unlink(linkTypeName, source, target) {
    this.getLinkType(linkTypeName);
    if (!this.links.get(linkTypeName).delete(JSON.stringify([source, target]))) fail('not_found', `${linkTypeName}: ${source} -> ${target} not found`);
    this.revision++;
  }

  /** Put back an edge removed by unlink() (undo), keeping its original createdAt. */
  restoreLink(linkTypeName, edge) {
    const lt = this.getLinkType(linkTypeName);
    const edges = this.links.get(linkTypeName);
    const k = JSON.stringify([edge.source, edge.target]);
    if (edges.has(k)) fail('duplicate_link', `${linkTypeName}: ${edge.source} -> ${edge.target} already exists`);
    if (!this.objects.get(lt.sourceType).has(edge.source) || !this.objects.get(lt.targetType).has(edge.target)) fail('not_found', `${linkTypeName}: endpoint missing`);
    const e = deepFreeze({ source: edge.source, target: edge.target, createdAt: edge.createdAt });
    this.#checkCardinality(lt, [...edges.values(), e]);
    edges.set(k, e);
    this.revision++;
    return e;
  }

  listLinks(linkTypeName) {
    this.getLinkType(linkTypeName);
    return [...this.links.get(linkTypeName).values()];
  }

  // ---- State export / import (used by persistence.mjs) --------------------

  /** A plain, JSON-safe copy of every definition, object, link and history entry. */
  exportState() {
    const sortBy = (k) => (a, b) => (canonicalJson(a[k]) < canonicalJson(b[k]) ? -1 : canonicalJson(a[k]) > canonicalJson(b[k]) ? 1 : 0);
    const objects = {};
    for (const [t, m] of [...this.objects].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const pk = this.objectTypes.get(t).primaryKey;
      objects[t] = clone([...m.values()].sort(sortBy(pk)));
    }
    const links = {};
    for (const [n, m] of [...this.links].sort(([a], [b]) => (a < b ? -1 : 1))) {
      links[n] = clone([...m.values()].sort((a, b) => {
        const ka = canonicalJson([a.source, a.target]), kb = canonicalJson([b.source, b.target]);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      }));
    }
    const defs = (m) => clone([...m.values()].sort((a, b) => (a.name < b.name ? -1 : 1)));
    return {
      format: STATE_FORMAT,
      objectTypes: defs(this.objectTypes),
      linkTypes: defs(this.linkTypes),
      metrics: defs(this.metrics),
      objects,
      links,
      history: clone(this.history),
      lineage: this.lineage.exportState(),
    };
  }

  /**
   * Rebuild a registry from exportState() output. Nothing is trusted: every
   * definition is re-normalised and must match what was stored, every object
   * is re-validated against its schema, every link re-checked for endpoints,
   * duplicates and cardinality. Versions, timestamps and history are kept.
   */
  static fromState(state, opts = {}) {
    if (!plainObject(state) || state.format !== STATE_FORMAT) fail('invalid_snapshot', `unsupported ontology state format: ${JSON.stringify(state?.format)}`);
    const r = new OntologyRegistry(opts);
    const arr = (v, what) => (Array.isArray(v) ? v : fail('invalid_snapshot', `${what} must be an array`));
    const meta = (d, what) => {
      if (!plainObject(d)) fail('invalid_snapshot', `${what} must be an object`);
      const { version, createdAt, updatedAt, ...body } = d;
      if (!Number.isSafeInteger(version) || version < 1) fail('invalid_snapshot', `${what}: bad version`);
      for (const ts of [createdAt, updatedAt]) if (!validTimestamp(ts)) fail('invalid_snapshot', `${what}: bad timestamp`);
      return { version, createdAt, updatedAt, body };
    };
    const install = (map, def, m, what) => {
      const { version, createdAt, updatedAt, ...normalised } = def;
      if (canonicalJson(normalised) !== canonicalJson(m.body)) fail('invalid_snapshot', `${what}: stored definition is not in canonical form`);
      map.set(m.body.name, deepFreeze({ ...clone(m.body), version: m.version, createdAt: m.createdAt, updatedAt: m.updatedAt }));
    };
    const deprecations = [];
    for (const d of arr(state.objectTypes, 'objectTypes')) {
      const m = meta(d, 'object type');
      const { deprecated, ...body } = m.body;
      if (r.objectTypes.has(body.name)) fail('invalid_snapshot', `duplicate object type ${body.name}`);
      if (deprecated !== undefined) {
        if (!plainObject(deprecated) || typeof deprecated.reason !== 'string' || !deprecated.reason.trim() || !validTimestamp(deprecated.at) || Object.keys(deprecated).length !== 2) {
          fail('invalid_snapshot', `${body.name}: bad deprecation record`);
        }
        deprecations.push([body.name, m]);
      }
      install(r.objectTypes, r.registerObjectType(body), { ...m, body }, `object type ${body.name}`);
    }
    for (const d of arr(state.linkTypes, 'linkTypes')) {
      const m = meta(d, 'link type');
      if (r.linkTypes.has(m.body.name)) fail('invalid_snapshot', `duplicate link type ${m.body.name}`);
      install(r.linkTypes, r.registerLinkType(m.body), m, `link type ${m.body.name}`);
    }
    for (const d of arr(state.metrics, 'metrics')) {
      const m = meta(d, 'metric');
      if (r.metrics.has(m.body.name)) fail('invalid_snapshot', `duplicate metric ${m.body.name}`);
      install(r.metrics, r.registerMetric(m.body), m, `metric ${m.body.name}`);
    }
    // Deprecation is applied last so links/metrics recorded before it still load.
    for (const [name, m] of deprecations) {
      r.objectTypes.set(name, deepFreeze({ ...clone(m.body), version: m.version, createdAt: m.createdAt, updatedAt: m.updatedAt }));
    }
    if (!plainObject(state.objects)) fail('invalid_snapshot', 'objects must be an object');
    for (const [t, list] of Object.entries(state.objects)) {
      const ot = r.objectTypes.get(t) || fail('invalid_snapshot', `objects of unknown type ${t}`);
      for (const o of arr(list, `objects.${t}`)) {
        if (r.objects.get(t).has(o?.[ot.primaryKey])) fail('invalid_snapshot', `${t}: duplicate primary key ${o[ot.primaryKey]}`);
        r.putObject(t, o);
      }
    }
    if (!plainObject(state.links)) fail('invalid_snapshot', 'links must be an object');
    for (const [n, list] of Object.entries(state.links)) {
      const lt = r.linkTypes.get(n) || fail('invalid_snapshot', `links of unknown type ${n}`);
      const edges = r.links.get(n);
      for (const e of arr(list, `links.${n}`)) {
        if (!plainObject(e) || Object.keys(e).some((k) => !['source', 'target', 'createdAt'].includes(k))) fail('invalid_snapshot', `${n}: bad link record`);
        if (!validTimestamp(e.createdAt)) fail('invalid_snapshot', `${n}: bad link timestamp`);
        if (!r.objects.get(lt.sourceType).has(e.source) || !r.objects.get(lt.targetType).has(e.target)) fail('invalid_snapshot', `${n}: dangling link ${e.source} -> ${e.target}`);
        const k = JSON.stringify([e.source, e.target]);
        if (edges.has(k)) fail('invalid_snapshot', `${n}: duplicate link ${e.source} -> ${e.target}`);
        const edge = deepFreeze({ source: e.source, target: e.target, createdAt: e.createdAt });
        r.#checkCardinality(lt, [...edges.values(), edge]);
        edges.set(k, edge);
      }
    }
    const history = arr(state.history, 'history');
    for (const h of history) {
      if (!plainObject(h) || !['objectType', 'linkType', 'metric'].includes(h.kind) || typeof h.name !== 'string' || !Number.isSafeInteger(h.version)
        || !validTimestamp(h.at) || !['created', 'updated'].includes(h.change)) fail('invalid_snapshot', 'bad history entry');
    }
    r.history = history.map((h) => deepFreeze({ kind: h.kind, name: h.name, version: h.version, at: h.at, change: h.change }));
    // Snapshots written before lineage existed have no lineage key.
    r.lineage.importState(state.lineage, validTimestamp);
    return r;
  }
}

export const STATE_FORMAT = 'cumulus-id-ontology/1';

function aggregate(m, ot, rows) {
  if (m.aggregation === 'count') return rows.length;
  const vals = rows.map((r) => r[m.property]).filter((v) => v !== undefined);
  if (m.aggregation === 'count_distinct') {
    if (ot.properties[m.property].type !== 'timestamp') return new Set(vals).size;
    // Equal instants written with different UTC offsets are one distinct value.
    const sorted = [...vals].sort((a, b) => cmp(a, b));
    return sorted.reduce((n, v, i) => (i === 0 || cmp(sorted[i - 1], v) !== 0 ? n + 1 : n), 0);
  }
  if (vals.length === 0) return m.aggregation === 'sum' ? 0 : null;
  switch (m.aggregation) {
    case 'sum': return vals.reduce((a, b) => a + b, 0);
    case 'avg': return vals.reduce((a, b) => a + b, 0) / vals.length;
    case 'min': return vals.reduce((a, b) => (cmpTyped(ot.properties[m.property], a, b) <= 0 ? a : b));
    case 'max': return vals.reduce((a, b) => (cmpTyped(ot.properties[m.property], a, b) >= 0 ? a : b));
    default: return null;
  }
}

function cmpTyped(p, a, b) {
  return p.type === 'timestamp' ? cmp(a, b) : a - b;
}
