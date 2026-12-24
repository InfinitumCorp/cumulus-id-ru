// Lineage and provenance graph for the ontology (Unity Catalog style).
//
// Nodes are strings "<kind>:<name>[#<field>]":
//   source:<name>[#<column>]   external dataset / table (and its columns); roots only
//   transform:<name>[#<field>] a job, view or function that reshapes data
//   object:<Type>[#<property>] an ontology Object Type (and a property of it)
//   link:<LinkType>            an ontology Link Type
//   metric:<name>              a governed metric
//   action:<name>              an action that writes ontology data, or reads it
//   consumer:<name>            a downstream reader (agent, dashboard, export); sinks only
//
// Explicit edges are recorded with an audit timestamp and actor. Edges into
// metrics and links are never recorded by hand: they are derived live from
// the governed definitions (a metric depends on its object type and on the
// properties it aggregates or filters on; a link type on its two object types),
// so lineage can never disagree with how a metric is actually computed.
//
// Object-level vs field-level: an object node "contains" its property nodes,
// so impact analysis from an object (or from a source feeding it) reaches
// every property. A property inherits the explicit edges of its object
// (a consumer that reads the whole Session reads Session.status), but not the
// object's derived row-set dependencies (an unfiltered count does not depend
// on any single property).
//
// Action nodes are derived live from the ActionEngine definitions attached
// with attachActions() (ActionEngine does this itself): an action is fed by
// the object types it targets or references and the link types it uses; a
// property the action only reads feeds the action (object:T#p -> action:X),
// and a property the action writes is produced by it (action:X -> object:T#p).
// A property that the same action both reads and writes (a status it tests
// in a precondition and sets) is recorded as an input only, so a read-modify-
// write never becomes a two-way loop. When an action definition changes its
// derived lineage changes with it, like metrics and links.

const NODE = /^(source|transform|object|link|metric|action|consumer):([A-Za-z0-9_.\-]{1,128})(?:#([A-Za-z0-9_.\-]{1,128}))?$/;
const FIELD_KINDS = new Set(['source', 'transform', 'object']);
const ACTOR = /^[A-Za-z0-9_.:@\-]{1,128}$/;
export const LINEAGE_KINDS = Object.freeze(['source', 'transform', 'object', 'link', 'metric', 'action', 'consumer']);

let OntologyErrorRef;
/** registry.mjs injects its error class here (avoids an import cycle). */
export function _setErrorClass(cls) { OntologyErrorRef = cls; }
const fail = (code, msg) => { throw new OntologyErrorRef(code, msg); };

export function parseNode(node) {
  const m = typeof node === 'string' ? NODE.exec(node) : null;
  if (!m) fail('invalid_lineage', `bad lineage node ${JSON.stringify(node)} (want kind:name or kind:name#field)`);
  const [, kind, name, field] = m;
  if (field !== undefined && !FIELD_KINDS.has(kind)) fail('invalid_lineage', `${node}: only source, transform and object nodes have fields`);
  return { kind, name, field, parent: field === undefined ? null : `${kind}:${name}` };
}

const edgeKey = (from, to) => JSON.stringify([from, to]);
const usedProps = (m) => [...new Set([...(m.property ? [m.property] : []), ...m.filter.map((f) => f.property)])].sort();

export class LineageGraph {
  /** @param {import('./registry.mjs').OntologyRegistry} registry */
  #actionCache = null;

  constructor(registry) {
    this.registry = registry;
    this.edges = new Map(); // key -> { from, to, description?, actor, at }
    this.log = []; // append-only: { op: 'add'|'remove', from, to, actor, at }
    this.actionSources = new Set(); // ActionEngines whose definitions feed action lineage
  }

  /**
   * Attach a source of action definitions (anything with listActionTypes(),
   * e.g. an ActionEngine). Lineage of action nodes is then derived live from
   * those definitions. Returns a function that detaches it again.
   */
  attachActions(source) {
    if (!source || typeof source.listActionTypes !== 'function') fail('invalid_lineage', 'attachActions needs a source with listActionTypes()');
    this.actionSources.add(source);
    return () => this.actionSources.delete(source);
  }

  /** All attached action definitions by name (the latest registration wins). */
  actionDefs() {
    const map = new Map();
    for (const s of this.actionSources) for (const d of s.listActionTypes()) map.set(d.name, d);
    return map;
  }

  /** Derived action lineage: Map<actionName, { out: [{node, relation}], in: [{node, relation}] }>. */
  #actionEdges() {
    const defs = this.actionDefs();
    const sig = [...defs.values()].map((d) => `${d.name}@${d.hash ?? d.version ?? ''}`).join('|');
    if (this.#actionCache?.sig === sig) return this.#actionCache.map;
    const map = new Map();
    const slot = (name) => {
      if (!map.has(name)) map.set(name, { out: [], in: [] });
      return map.get(name);
    };
    const add = (name, side, node, relation) => {
      const list = slot(name)[side];
      if (!list.some((x) => x.node === node)) list.push({ node, relation });
    };
    const r = this.registry;
    for (const def of defs.values()) {
      const reads = new Map(), writes = new Map(), links = new Set(), objects = new Map();
      objects.set(def.objectType, 'targets');
      for (const p of Object.values(def.parameters ?? {})) {
        if (p?.type === 'objectRef' && p.objectType !== def.objectType) objects.set(p.objectType, 'references');
      }
      const touch = (m, type, prop) => { const k = `${type}\u0000${prop}`; if (!m.has(k)) m.set(k, { type, prop }); };
      for (const f of def.preconditions ?? []) touch(reads, def.objectType, f.property);
      for (const e of def.edits ?? []) {
        if (e.op === 'set') touch(writes, def.objectType, e.property);
        else if (e.op === 'setLinked') {
          const lt = r.linkTypes.get(e.linkType);
          if (!lt) continue;
          links.add(lt.name);
          for (const f of e.where ?? []) touch(reads, lt.targetType, f.property);
          for (const k of Object.keys(e.set ?? {})) touch(writes, lt.targetType, k);
        } else if (e.op === 'link' || e.op === 'unlink') {
          const lt = r.linkTypes.get(e.linkType);
          if (lt) links.add(lt.name);
        }
      }
      for (const [type, relation] of objects) add(def.name, 'in', `object:${type}`, relation);
      for (const l of links) add(def.name, 'in', `link:${l}`, 'uses');
      for (const k of new Set([...reads.keys(), ...writes.keys()])) {
        const { type, prop } = reads.get(k) ?? writes.get(k);
        const node = `object:${type}#${prop}`;
        // Written-only fields are outputs of the action; read (or read+write) fields are inputs.
        if (writes.has(k) && !reads.has(k)) add(def.name, 'out', node, 'writes');
        else add(def.name, 'in', node, writes.has(k) ? 'reads_writes' : 'reads');
      }
    }
    this.#actionCache = { sig, map };
    return map;
  }

  /** Derived edges leaving/entering an action node, or feeding from a node into an action. */
  #actionNeighbours(node, direction) {
    const map = this.#actionEdges();
    if (!map.size) return [];
    const out = [];
    const p = parseNode(node);
    if (p.kind === 'action') {
      for (const x of map.get(p.name)?.[direction === 'out' ? 'out' : 'in'] ?? []) out.push({ node: x.node, relation: x.relation });
      return out;
    }
    // Other nodes: an action's `in` edge node -> action is outgoing from node;
    // an action's `out` edge action -> node is incoming to node.
    const side = direction === 'out' ? 'in' : 'out';
    for (const [name, g] of map) {
      for (const x of g[side]) if (x.node === node) out.push({ node: `action:${name}`, relation: x.relation });
    }
    return out;
  }

  /** Throws unless node is well formed and, for ontology nodes, defined. */
  checkNode(node) {
    const p = parseNode(node);
    const r = this.registry;
    if (p.kind === 'object') {
      const ot = r.objectTypes.get(p.name) || fail('invalid_lineage', `${node}: unknown object type`);
      if (p.field !== undefined && !ot.properties[p.field]) fail('invalid_lineage', `${node}: ${p.name} has no property ${p.field}`);
    } else if (p.kind === 'link') {
      if (!r.linkTypes.has(p.name)) fail('invalid_lineage', `${node}: unknown link type`);
    } else if (p.kind === 'metric') {
      if (!r.metrics.has(p.name)) fail('invalid_lineage', `${node}: unknown metric`);
    }
    return p;
  }

  /**
   * Record that data flows from `from` to `to`. Refuses: edges into sources,
   * out of consumers, into metrics/links (derived), self-edges, a property
   * feeding its own object, duplicates and cycles.
   */
  addEdge({ from, to, description, actor = 'system' }, { at } = {}) {
    const f = this.checkNode(from), t = this.checkNode(to);
    if (typeof actor !== 'string' || !ACTOR.test(actor)) fail('invalid_lineage', `bad actor ${JSON.stringify(actor)}`);
    if (from === to) fail('invalid_lineage', `${from}: self edge`);
    if (t.kind === 'source') fail('invalid_lineage', `${to}: sources are roots (nothing flows into them)`);
    if (f.kind === 'consumer') fail('invalid_lineage', `${from}: consumers are sinks (nothing flows out of them)`);
    if (t.kind === 'metric' || t.kind === 'link') fail('invalid_lineage', `${to}: inputs of ${t.kind}s are derived from their definition`);
    if (f.parent === to || t.parent === from) fail('invalid_lineage', `${from} -> ${to}: a field and its own ${f.kind} are already related`);
    const k = edgeKey(from, to);
    if (this.edges.has(k)) fail('duplicate_lineage', `${from} -> ${to} already recorded`);
    if (this.#reaches(to, from)) fail('lineage_cycle', `${from} -> ${to} would create a cycle`);
    const e = Object.freeze({
      from, to,
      ...(description === undefined ? {} : { description: String(description).slice(0, 500) }),
      actor,
      at: at ?? this.registry.now(),
    });
    this.edges.set(k, e);
    this.log.push(Object.freeze({ op: 'add', from, to, actor, at: e.at }));
    return e;
  }

  removeEdge({ from, to, actor = 'system' }) {
    if (typeof actor !== 'string' || !ACTOR.test(actor)) fail('invalid_lineage', `bad actor ${JSON.stringify(actor)}`);
    if (!this.edges.delete(edgeKey(from, to))) fail('not_found', `lineage edge ${from} -> ${to} not found`);
    this.log.push(Object.freeze({ op: 'remove', from, to, actor, at: this.registry.now() }));
  }

  listEdges() {
    return [...this.edges.values()].sort((a, b) => (edgeKey(a.from, a.to) < edgeKey(b.from, b.to) ? -1 : 1));
  }

  /** True if any explicit edge or attached action definition references object type `type` (optionally one property). */
  references(type, prop) {
    const hit = (n) => {
      const p = parseNode(n);
      return p.kind === 'object' && p.name === type && (prop === undefined || p.field === prop);
    };
    if ([...this.edges.values()].some((e) => hit(e.from) || hit(e.to))) return true;
    for (const g of this.#actionEdges().values()) {
      for (const x of [...g.in, ...g.out]) if (hit(x.node)) return true;
    }
    return false;
  }

  /** Would `goal` (or a field of it, or its parent) be downstream of `start`? */
  #reaches(start, goal) {
    const g = parseNode(goal);
    const hit = (n) => n === goal || n === g.parent || parseNode(n).parent === goal;
    const seen = new Set([start]);
    const q = [start];
    while (q.length) {
      const n = q.shift();
      if (hit(n)) return true;
      for (const { node } of this.outgoing(n)) if (!seen.has(node)) { seen.add(node); q.push(node); }
    }
    return false;
  }

  // ---- traversal ---------------------------------------------------------

  /** Downstream neighbours: [{ node, relation }]. */
  outgoing(node) {
    const p = this.checkNode(node);
    const r = this.registry;
    const out = [];
    for (const e of this.edges.values()) if (e.from === node) out.push({ node: e.to, relation: 'flows_to' });
    if (p.parent) for (const e of this.edges.values()) if (e.from === p.parent) out.push({ node: e.to, relation: 'via_parent' });
    if (p.kind === 'object' && !p.field) {
      for (const prop of Object.keys(r.objectTypes.get(p.name).properties)) out.push({ node: `${node}#${prop}`, relation: 'contains' });
      for (const m of r.metrics.values()) if (m.objectType === p.name) out.push({ node: `metric:${m.name}`, relation: 'rows_of' });
      for (const l of r.linkTypes.values()) if (l.sourceType === p.name || l.targetType === p.name) out.push({ node: `link:${l.name}`, relation: 'endpoint_of' });
    }
    if (p.kind === 'object' && p.field) {
      for (const m of r.metrics.values()) if (m.objectType === p.name && usedProps(m).includes(p.field)) out.push({ node: `metric:${m.name}`, relation: 'computes' });
    }
    if ((p.kind === 'source' || p.kind === 'transform') && !p.field) {
      for (const e of this.edges.values()) if (parseNode(e.from).parent === node) out.push({ node: e.from, relation: 'contains' });
    }
    for (const x of this.#actionNeighbours(node, 'out')) out.push(x);
    return dedupe(out);
  }

  /** Upstream neighbours: [{ node, relation }]. */
  incoming(node) {
    const p = this.checkNode(node);
    const r = this.registry;
    const inc = [];
    for (const e of this.edges.values()) if (e.to === node) inc.push({ node: e.from, relation: 'flows_to' });
    if (p.parent) for (const e of this.edges.values()) if (e.to === p.parent) inc.push({ node: e.from, relation: 'via_parent' });
    if (p.kind === 'object' && !p.field) {
      for (const e of this.edges.values()) if (parseNode(e.to).parent === node) inc.push({ node: e.from, relation: 'feeds_field' });
    }
    if (p.kind === 'metric') {
      const m = r.metrics.get(p.name);
      inc.push({ node: `object:${m.objectType}`, relation: 'rows_of' });
      for (const prop of usedProps(m)) inc.push({ node: `object:${m.objectType}#${prop}`, relation: 'computes' });
    }
    if (p.kind === 'link') {
      const l = r.linkTypes.get(p.name);
      inc.push({ node: `object:${l.sourceType}`, relation: 'endpoint_of' });
      if (l.targetType !== l.sourceType) inc.push({ node: `object:${l.targetType}`, relation: 'endpoint_of' });
    }
    for (const x of this.#actionNeighbours(node, 'in')) inc.push(x);
    return dedupe(inc);
  }

  #walk(start, dir, maxDepth) {
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 64) fail('invalid_query', 'maxDepth must be an integer 1..64');
    this.checkNode(start);
    const step = dir === 'down' ? (n) => this.outgoing(n) : (n) => this.incoming(n);
    const found = new Map([[start, { node: start, depth: 0, path: [start] }]]);
    let frontier = [start];
    for (let d = 1; d <= maxDepth && frontier.length; d++) {
      const next = [];
      for (const n of frontier) {
        for (const { node, relation } of step(n)) {
          if (found.has(node)) continue;
          found.set(node, { node, kind: parseNode(node).kind, depth: d, relation, path: [...found.get(n).path, node] });
          next.push(node);
        }
      }
      frontier = next;
    }
    found.delete(start);
    return [...found.values()].sort((a, b) => a.depth - b.depth || (a.node < b.node ? -1 : 1));
  }

  /**
   * Impact analysis: everything downstream of `node` (an object, a property,
   * a source column, ...), each with its depth and one shortest path.
   * `consumers` lists the agents/dashboards/actions that would be affected.
   */
  impact(node, { maxDepth = 32 } = {}) {
    const downstream = this.#walk(node, 'down', maxDepth);
    const pick = (...kinds) => downstream.filter((x) => kinds.includes(x.kind)).map((x) => x.node);
    return { node, downstream, consumers: pick('consumer', 'action'), metrics: pick('metric'), objects: pick('object'), links: pick('link') };
  }

  /** Provenance: everything upstream of `node`; `sources` are its roots. */
  provenance(node, { maxDepth = 32 } = {}) {
    const upstream = this.#walk(node, 'up', maxDepth);
    return { node, upstream, sources: upstream.filter((x) => x.kind === 'source').map((x) => x.node) };
  }

  // ---- state -------------------------------------------------------------

  exportState() {
    return { edges: this.listEdges().map((e) => ({ ...e })), log: this.log.map((l) => ({ ...l })) };
  }

  /** Re-adds every edge through addEdge (so all checks run again) and restores the log. */
  importState(state, isTs) {
    if (state === undefined) return;
    const bad = (m) => fail('invalid_snapshot', `lineage: ${m}`);
    if (!state || typeof state !== 'object' || !Array.isArray(state.edges) || !Array.isArray(state.log)) bad('edges and log must be arrays');
    for (const e of state.edges) {
      if (!e || typeof e !== 'object' || Object.keys(e).some((k) => !['from', 'to', 'description', 'actor', 'at'].includes(k))) bad('bad edge record');
      if (typeof e.at !== 'string' || !isTs(e.at)) bad('bad edge timestamp');
      if (typeof e.actor !== 'string') bad('edge actor missing');
      try {
        this.addEdge({ from: e.from, to: e.to, description: e.description, actor: e.actor }, { at: e.at });
      } catch (err) { bad(`${e.from} -> ${e.to}: ${err.message}`); }
      if (e.description !== undefined && this.edges.get(edgeKey(e.from, e.to)).description !== e.description) bad('edge description not canonical');
    }
    for (const l of state.log) {
      if (!l || typeof l !== 'object' || !['add', 'remove'].includes(l.op) || typeof l.from !== 'string' || typeof l.to !== 'string' || !NODE.test(l.from) || !NODE.test(l.to)
        || typeof l.actor !== 'string' || !ACTOR.test(l.actor) || typeof l.at !== 'string' || !isTs(l.at) || Object.keys(l).length !== 5) bad('bad log entry');
    }
    // The audit log must replay to exactly the edge set (add/remove in order).
    const live = new Set();
    const added = new Map();
    for (const l of state.log) {
      const k = edgeKey(l.from, l.to);
      if (l.op === 'add') { if (live.has(k)) bad(`log adds ${l.from} -> ${l.to} twice`); live.add(k); added.set(k, l); }
      else if (!live.delete(k)) bad(`log removes ${l.from} -> ${l.to} which is not live`);
    }
    if (live.size !== this.edges.size || [...live].some((k) => !this.edges.has(k))) bad('log does not replay to the recorded edges');
    for (const k of live) {
      const e = this.edges.get(k), l = added.get(k);
      if (e.actor !== l.actor || e.at !== l.at) bad(`log entry for ${e.from} -> ${e.to} disagrees with the edge's actor or timestamp`);
    }
    this.log = state.log.map((l) => Object.freeze({ op: l.op, from: l.from, to: l.to, actor: l.actor, at: l.at }));
  }
}

function dedupe(list) {
  const seen = new Set();
  return list.filter((x) => (seen.has(x.node) ? false : (seen.add(x.node), true)));
}
