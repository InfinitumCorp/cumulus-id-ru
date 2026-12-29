// Ontology query engine: policy-aware object search, link traversal
// (neighbours, breadth-first expansion, multi-hop paths with depth limits)
// and governed metric aggregation, over an OntologyRegistry.
//
// Indexes (link adjacency and per-property equality) are built on demand and
// dropped whenever registry.revision moves, so a query never sees stale data.
//
// Every call takes a principal and a Policy (the same one actions use):
//   - reading objects of type T needs permission `query:T`;
//   - row rules whose permission covers `query:T` hide rows (a hidden object
//     is reported as not_found and is never traversed through);
//   - properties the principal may not read are redacted from results, and
//     filtering, ordering or grouping on them is refused (policy_denied),
//     so a filter cannot be used to probe a hidden value;
//   - aggregating metric m needs `metric:m`; rows hidden by the row rules of
//     the metric's object type are left out of the result.
// Zero dependencies; Node >= 20.

import { OntologyError, filterMatches } from './registry.mjs';
import { Policy, normalizePrincipal } from './actions.mjs';

const fail = (code, msg) => { throw new OntologyError(code, msg); };
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nodeKey = (t, id) => JSON.stringify([t, id]);

export const QUERY_LIMITS = Object.freeze({
  searchDefault: 50, searchMax: 500, neighborsMax: 1000, traverseMax: 1000,
  maxDepth: 6, pathsMax: 100, maxExpansions: 100000,
});
export const DIRECTIONS = Object.freeze(['out', 'in', 'both']);

function intIn(v, lo, hi, dflt, what) {
  if (v === undefined) return dflt;
  if (!Number.isSafeInteger(v) || v < lo || v > hi) fail('invalid_query', `${what} must be an integer from ${lo} to ${hi}`);
  return v;
}

function cmpValues(type, a, b) {
  if (a === undefined && b === undefined) return 0;
  if (a === undefined) return 1; // missing values sort last
  if (b === undefined) return -1;
  if (type === 'timestamp') return Date.parse(a) - Date.parse(b);
  if (type === 'boolean') return Number(a) - Number(b);
  if (typeof a === 'number') return a - b;
  return a < b ? -1 : a > b ? 1 : 0;
}

export class QueryEngine {
  #rev = -1;
  #adj = null; // nodeKey -> [{ linkType, direction, objectType, id }]
  #eq = new Map(); // "Type\0prop" -> Map<value, Set<pk>>

  /**
   * @param {import('./registry.mjs').OntologyRegistry} registry
   * @param {{ policy: Policy | object }} opts
   */
  constructor(registry, { policy } = {}) {
    this.registry = registry;
    this.policy = policy instanceof Policy ? policy : new Policy(registry, policy ?? {});
  }

  // ---- indexes -----------------------------------------------------------

  #fresh() {
    if (this.#rev !== this.registry.revision) {
      this.#rev = this.registry.revision;
      this.#adj = null;
      this.#eq.clear();
    }
  }

  #adjacency() {
    this.#fresh();
    if (this.#adj) return this.#adj;
    const adj = new Map();
    const push = (k, v) => { if (!adj.has(k)) adj.set(k, []); adj.get(k).push(v); };
    for (const [name, edges] of [...this.registry.links].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const lt = this.registry.linkTypes.get(name);
      for (const e of edges.values()) {
        push(nodeKey(lt.sourceType, e.source), { linkType: name, direction: 'out', objectType: lt.targetType, id: e.target, directional: lt.directional });
        push(nodeKey(lt.targetType, e.target), { linkType: name, direction: 'in', objectType: lt.sourceType, id: e.source, directional: lt.directional });
      }
    }
    this.#adj = adj;
    return adj;
  }

  /** Ids of objectType whose property equals value (index built on first use). */
  #eqLookup(objectType, property, value) {
    this.#fresh();
    const k = `${objectType}\u0000${property}`;
    let idx = this.#eq.get(k);
    if (!idx) {
      idx = new Map();
      const pk = this.registry.getObjectType(objectType).primaryKey;
      for (const o of this.registry.objects.get(objectType).values()) {
        const v = o[property];
        if (v === undefined) continue;
        if (!idx.has(v)) idx.set(v, new Set());
        idx.get(v).add(o[pk]);
      }
      this.#eq.set(k, idx);
    }
    return idx.get(value) ?? new Set();
  }

  // ---- policy helpers ----------------------------------------------------

  #principal(p) { return normalizePrincipal(p); }

  /** Normalise a query filter; bad clauses are invalid_query (not a definition error). */
  #filter(objectType, filter, where) {
    try {
      return this.registry.normalizeFilter(objectType, filter ?? [], where);
    } catch (e) {
      if (e instanceof OntologyError && (e.code === 'invalid_definition' || e.code === 'invalid_object')) fail('invalid_query', e.message);
      throw e;
    }
  }

  #requireType(principal, objectType) {
    this.registry.getObjectType(objectType);
    const perm = `query:${objectType}`;
    if (!this.policy.has(principal, perm)) fail('policy_denied', `${principal.id} lacks ${perm}`);
  }

  #canQuery(principal, objectType) {
    return this.policy.has(principal, `query:${objectType}`);
  }

  #visible(principal, objectType, obj) {
    return this.policy.rowDenials(principal, `query:${objectType}`, objectType, obj).length === 0;
  }

  #requireReadable(principal, objectType, props, what) {
    for (const p of props) {
      if (!this.policy.canRead(principal, objectType, p)) fail('policy_denied', `${what}: ${principal.id} may not read ${objectType}.${p}`);
    }
  }

  #view(principal, objectType, obj) {
    return { objectType, id: obj[this.registry.getObjectType(objectType).primaryKey], properties: this.policy.redact(principal, objectType, obj) };
  }

  /** The object if it exists and is visible to the principal, else null. */
  #load(principal, objectType, id) {
    const o = this.registry.getObject(objectType, id);
    return o && this.#visible(principal, objectType, o) ? o : null;
  }

  #ref(principal, ref, what) {
    if (!plain(ref) || typeof ref.objectType !== 'string' || ref.id === undefined) fail('invalid_query', `${what} must be { objectType, id }`);
    this.#requireType(principal, ref.objectType);
    const o = this.#load(principal, ref.objectType, ref.id);
    if (!o) fail('not_found', `${ref.objectType} ${ref.id} not found`);
    return o;
  }

  #linkTypeSet(linkTypes) {
    if (linkTypes === undefined) return null;
    if (!Array.isArray(linkTypes) || linkTypes.length === 0) fail('invalid_query', 'linkTypes must be a non-empty array');
    for (const n of linkTypes) this.registry.getLinkType(n);
    return new Set(linkTypes);
  }

  #direction(d) {
    const v = d ?? 'both';
    if (!DIRECTIONS.includes(v)) fail('invalid_query', `direction must be one of ${DIRECTIONS.join(', ')}`);
    return v;
  }

  /** Visible edges leaving a node, in a stable order. */
  #edges(principal, objectType, id, linkSet, direction) {
    const out = [];
    for (const e of this.#adjacency().get(nodeKey(objectType, id)) ?? []) {
      if (linkSet && !linkSet.has(e.linkType)) continue;
      if (direction !== 'both' && e.direction !== direction && e.directional) continue;
      if (!this.#canQuery(principal, e.objectType)) continue;
      const o = this.#load(principal, e.objectType, e.id);
      if (o) out.push({ ...e, object: o });
    }
    return out;
  }

  // ---- queries -----------------------------------------------------------

  /** One object by primary key (redacted); not_found if missing or hidden by row policy. */
  get(principalInput, objectType, id) {
    const principal = this.#principal(principalInput);
    this.#requireType(principal, objectType);
    const o = this.#load(principal, objectType, id);
    if (!o) fail('not_found', `${objectType} ${id} not found`);
    return this.#view(principal, objectType, o);
  }

  /**
   * Filtered search over one object type.
   * { objectType, filter?: [{property, op, value}], orderBy?: [{property, direction: 'asc'|'desc'}],
   *   limit?: 1..500 (default 50), offset?: >= 0 }
   * -> { objectType, total, offset, items: [{ objectType, id, properties }], nextOffset }
   */
  search(principalInput, query = {}) {
    const principal = this.#principal(principalInput);
    if (!plain(query)) fail('invalid_query', 'query must be an object');
    const { objectType } = query;
    this.#requireType(principal, objectType);
    const r = this.registry;
    const ot = r.getObjectType(objectType);
    const filter = this.#filter(objectType, query.filter, `search ${objectType}`);
    this.#requireReadable(principal, objectType, filter.map((f) => f.property), 'filter');
    if (!Array.isArray(query.orderBy ?? [])) fail('invalid_query', 'orderBy must be an array');
    const orderBy = (query.orderBy ?? []).map((o, i) => {
      if (typeof o === 'string') o = { property: o };
      if (!plain(o) || !ot.properties[o.property]) fail('invalid_query', `orderBy[${i}]: unknown property`);
      const dir = o.direction ?? 'asc';
      if (!['asc', 'desc'].includes(dir)) fail('invalid_query', `orderBy[${i}]: direction must be asc or desc`);
      return { property: o.property, sign: dir === 'desc' ? -1 : 1 };
    });
    this.#requireReadable(principal, objectType, orderBy.map((o) => o.property), 'orderBy');
    const limit = intIn(query.limit, 1, QUERY_LIMITS.searchMax, QUERY_LIMITS.searchDefault, 'limit');
    const offset = intIn(query.offset, 0, Number.MAX_SAFE_INTEGER, 0, 'offset');

    // Narrow with the most selective equality index, then apply every clause.
    let candidates = null;
    for (const f of filter) {
      if (f.op !== 'eq' && f.op !== 'in') continue;
      const ids = new Set();
      for (const v of f.op === 'eq' ? [f.value] : f.value) for (const id of this.#eqLookup(objectType, f.property, v)) ids.add(id);
      if (!candidates || ids.size < candidates.size) candidates = ids;
    }
    const store = r.objects.get(objectType);
    const pool = candidates ? [...candidates].map((id) => store.get(id)) : [...store.values()];
    const hits = pool.filter((o) => o && filter.every((f) => filterMatches(o, f)) && this.#visible(principal, objectType, o));
    const pk = ot.primaryKey;
    hits.sort((a, b) => {
      for (const o of orderBy) {
        const c = cmpValues(ot.properties[o.property].type, a[o.property], b[o.property]);
        if (c) return o.sign * c;
      }
      return cmpValues(ot.properties[pk].type, a[pk], b[pk]);
    });
    const page = hits.slice(offset, offset + limit);
    return {
      objectType, total: hits.length, offset,
      items: page.map((o) => this.#view(principal, objectType, o)),
      nextOffset: offset + page.length < hits.length ? offset + page.length : null,
    };
  }

  /**
   * Objects directly linked to `from`.
   * { from: { objectType, id }, linkTypes?, direction?: 'out'|'in'|'both', limit? }
   * Undirected link types (directional: false) are followed either way.
   */
  neighbors(principalInput, query = {}) {
    const principal = this.#principal(principalInput);
    if (!plain(query)) fail('invalid_query', 'query must be an object');
    this.#ref(principal, query.from, 'from');
    const linkSet = this.#linkTypeSet(query.linkTypes);
    const direction = this.#direction(query.direction);
    const limit = intIn(query.limit, 1, QUERY_LIMITS.neighborsMax, QUERY_LIMITS.neighborsMax, 'limit');
    const all = this.#edges(principal, query.from.objectType, query.from.id, linkSet, direction);
    return {
      from: { objectType: query.from.objectType, id: query.from.id },
      total: all.length,
      items: all.slice(0, limit).map((e) => ({ linkType: e.linkType, direction: e.direction, ...this.#view(principal, e.objectType, e.object) })),
    };
  }

  /**
   * Breadth-first expansion from `from` up to maxDepth hops (1..6, default 2).
   * Each reachable object appears once, at its shortest depth, with the path
   * that reached it. targetType keeps only objects of that type in the output
   * (traversal still passes through other types).
   */
  traverse(principalInput, query = {}) {
    const principal = this.#principal(principalInput);
    if (!plain(query)) fail('invalid_query', 'query must be an object');
    this.#ref(principal, query.from, 'from');
    const linkSet = this.#linkTypeSet(query.linkTypes);
    const direction = this.#direction(query.direction);
    const maxDepth = intIn(query.maxDepth, 1, QUERY_LIMITS.maxDepth, 2, 'maxDepth');
    const limit = intIn(query.limit, 1, QUERY_LIMITS.traverseMax, QUERY_LIMITS.traverseMax, 'limit');
    if (query.targetType !== undefined) this.#requireType(principal, query.targetType);
    const start = nodeKey(query.from.objectType, query.from.id);
    const seen = new Set([start]);
    let frontier = [{ objectType: query.from.objectType, id: query.from.id, path: [] }];
    const out = [];
    let truncated = false;
    let expansions = 0;
    for (let depth = 1; depth <= maxDepth && frontier.length; depth++) {
      const next = [];
      for (const n of frontier) {
        for (const e of this.#edges(principal, n.objectType, n.id, linkSet, direction)) {
          if (++expansions > QUERY_LIMITS.maxExpansions) fail('query_too_large', 'traversal exceeded the expansion budget; narrow linkTypes or maxDepth');
          const k = nodeKey(e.objectType, e.id);
          if (seen.has(k)) continue;
          seen.add(k);
          const path = [...n.path, { linkType: e.linkType, direction: e.direction, objectType: e.objectType, id: e.id }];
          next.push({ objectType: e.objectType, id: e.id, path });
          if (query.targetType && e.objectType !== query.targetType) continue;
          if (out.length >= limit) { truncated = true; continue; }
          out.push({ depth, path, ...this.#view(principal, e.objectType, e.object) });
        }
      }
      frontier = next;
    }
    return { from: { objectType: query.from.objectType, id: query.from.id }, maxDepth, truncated, items: out };
  }

  /**
   * Every simple path (no repeated object) from `from` to `to` of at most
   * maxDepth hops (1..6, default 4), shortest first, at most `limit` (<= 100).
   */
  paths(principalInput, query = {}) {
    const principal = this.#principal(principalInput);
    if (!plain(query)) fail('invalid_query', 'query must be an object');
    this.#ref(principal, query.from, 'from');
    this.#ref(principal, query.to, 'to');
    const linkSet = this.#linkTypeSet(query.linkTypes);
    const direction = this.#direction(query.direction);
    const maxDepth = intIn(query.maxDepth, 1, QUERY_LIMITS.maxDepth, 4, 'maxDepth');
    const limit = intIn(query.limit, 1, QUERY_LIMITS.pathsMax, 20, 'limit');
    const goal = nodeKey(query.to.objectType, query.to.id);
    const found = [];
    let expansions = 0;
    // Iterative deepening keeps results shortest-first and stops early at limit.
    for (let d = 1; d <= maxDepth && found.length < limit; d++) {
      const onPath = new Set([nodeKey(query.from.objectType, query.from.id)]);
      const walk = (t, id, steps) => {
        if (found.length >= limit) return;
        for (const e of this.#edges(principal, t, id, linkSet, direction)) {
          if (++expansions > QUERY_LIMITS.maxExpansions) fail('query_too_large', 'path search exceeded the expansion budget; narrow linkTypes or maxDepth');
          const k = nodeKey(e.objectType, e.id);
          if (onPath.has(k)) continue;
          const step = { linkType: e.linkType, direction: e.direction, objectType: e.objectType, id: e.id };
          if (steps.length + 1 === d) {
            if (k === goal) { found.push([...steps, step]); if (found.length >= limit) return; }
            continue;
          }
          if (k === goal) continue; // a shorter path ends here; counted at its own depth
          onPath.add(k);
          walk(e.objectType, e.id, [...steps, step]);
          onPath.delete(k);
        }
      };
      walk(query.from.objectType, query.from.id, []);
    }
    return {
      from: { objectType: query.from.objectType, id: query.from.id },
      to: { objectType: query.to.objectType, id: query.to.id },
      maxDepth,
      paths: found.map((steps) => ({ length: steps.length, steps })),
    };
  }

  /**
   * Evaluate a governed metric: { metric, groupBy?: [prop], filter? }.
   * Needs metric:<name>; group-by and filter properties must be readable;
   * rows hidden by row policy are excluded.
   */
  aggregate(principalInput, query = {}) {
    const principal = this.#principal(principalInput);
    if (!plain(query)) fail('invalid_query', 'query must be an object');
    const m = this.registry.getMetric(query.metric);
    const perm = `metric:${m.name}`;
    if (!this.policy.has(principal, perm)) fail('policy_denied', `${principal.id} lacks ${perm}`);
    const groupBy = query.groupBy ?? [];
    if (!Array.isArray(groupBy) || !groupBy.every((g) => typeof g === 'string')) fail('invalid_query', 'groupBy must be an array of property names');
    if (new Set(groupBy).size !== groupBy.length) fail('invalid_query', 'groupBy must not repeat a property');
    const filter = this.#filter(m.objectType, query.filter, `metric ${m.name}`);
    this.#requireReadable(principal, m.objectType, [...groupBy, ...filter.map((f) => f.property)], 'aggregate');
    const rows = this.registry.computeMetric(m.name, {
      groupBy, filter, where: (o) => this.#visible(principal, m.objectType, o),
    });
    return { metric: m.name, version: m.version, objectType: m.objectType, aggregation: m.aggregation, unit: m.unit ?? null, groupBy, rows };
  }
}
