// Agent surface for the ontology: MCP-style tool descriptors and one
// dispatcher shared by in-process agents and an HTTP handler.
//
//   const surface = new OntologyAgentSurface({ registry, query, actions });
//   surface.listTools(principal)              -> [{ name, description, inputSchema }]
//   surface.callTool(principal, name, args)   -> { ok: true, result } | { ok: false, error: { code, message } }
//   createOntologyHttpHandler(surface, { authenticate })  -> (req, res) handler
//
// Every call goes through the same QueryEngine / ActionEngine checks as a
// direct caller: RBAC/ABAC row and column policy, redaction, preconditions,
// dry-run and the hash-chained audit log. The surface adds no privileges of
// its own; tools a principal cannot use are left out of listTools(), and
// calling one anyway is policy_denied. Lineage tools need `lineage:read`.
// Zero dependencies; Node >= 20.

import { OntologyError } from './registry.mjs';
import { normalizePrincipal } from './actions.mjs';
import { QUERY_LIMITS, DIRECTIONS } from './query.mjs';

const fail = (code, msg) => { throw new OntologyError(code, msg); };
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const LINEAGE_PERMISSION = 'lineage:read';
export const AGENT_HTTP_LIMITS = Object.freeze({ maxBodyBytes: 64 * 1024 });

/** HTTP status for an OntologyError code. */
export function statusForCode(code) {
  switch (code) {
    case 'unauthenticated': return 401;
    case 'policy_denied': return 403;
    case 'not_found': case 'unknown_tool': return 404;
    case 'precondition_failed': case 'cardinality': case 'duplicate_link': case 'incompatible_change': case 'deprecated': return 409;
    case 'query_too_large': return 422;
    case 'method_not_allowed': return 405;
    case 'payload_too_large': return 413;
    case 'unsupported_media_type': return 415;
    case 'invalid_query': case 'invalid_parameters': case 'invalid_object': case 'invalid_principal':
    case 'invalid_lineage': case 'invalid_request': case 'secret_property': return 400;
    default: return 500;
  }
}

// ---- JSON Schema fragments --------------------------------------------------

const REF = (what) => ({
  type: 'object', additionalProperties: false, required: ['objectType', 'id'],
  description: what,
  properties: { objectType: { type: 'string' }, id: { type: ['string', 'integer'] } },
});
const FILTER = {
  type: 'array', maxItems: 32,
  items: {
    type: 'object', additionalProperties: false, required: ['property', 'op'],
    properties: { property: { type: 'string' }, op: { enum: ['eq', 'ne', 'in', 'gt', 'gte', 'lt', 'lte', 'exists'] }, value: {} },
  },
};
const LINK_TYPES = { type: 'array', items: { type: 'string' }, description: 'Only follow these link types (default: all).' };
const DIRECTION = { enum: [...DIRECTIONS], description: 'out = source->target, in = target->source, both (default).' };
const LINEAGE_NODE = { type: 'string', description: 'kind:name or kind:name#field, e.g. object:Session#status, source:postgres.cumulus_id' };
const DEPTH = (dflt) => ({ type: 'integer', minimum: 1, maximum: QUERY_LIMITS.maxDepth, default: dflt });

function paramSchema(p) {
  const s = {};
  if (p.type === 'string') Object.assign(s, { type: 'string', maxLength: p.maxLength });
  else if (p.type === 'integer') s.type = 'integer';
  else if (p.type === 'number') s.type = 'number';
  else if (p.type === 'boolean') s.type = 'boolean';
  else if (p.type === 'timestamp') Object.assign(s, { type: 'string', format: 'date-time' });
  else if (p.type === 'enum') Object.assign(s, { type: 'string', enum: [...p.values] });
  else if (p.type === 'objectRef') Object.assign(s, { type: ['string', 'integer'], description: `Primary key of a ${p.objectType}` });
  if (p.description && p.type !== 'objectRef') s.description = p.description;
  return s;
}

// ---- surface ----------------------------------------------------------------

export class OntologyAgentSurface {
  /**
   * @param {{ registry: import('./registry.mjs').OntologyRegistry,
   *           query: import('./query.mjs').QueryEngine,
   *           actions?: import('./actions.mjs').ActionEngine,
   *           onCommit?: (result) => void }} opts
   * onCommit runs after a committed (not dry-run) action, e.g. to persist the registry.
   */
  constructor({ registry, query, actions, onCommit } = {}) {
    if (!registry || !query) throw new TypeError('registry and query are required');
    this.registry = registry;
    this.query = query;
    this.actions = actions ?? null;
    this.policy = query.policy;
    this.onCommit = onCommit ?? null;
    this.tools = new Map([
      ['ontology_describe', {
        description: 'The ontology as this caller may see it: object types with readable properties, link types, governed metrics and runnable actions. Call this first.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        visible: () => true,
        run: (p) => this.describe(p),
      }],
      ['ontology_get', {
        description: 'One object by primary key. Properties the caller may not read are omitted.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['objectType', 'id'], properties: { objectType: { type: 'string' }, id: { type: ['string', 'integer'] } } },
        visible: (p) => this.#anyQuery(p),
        run: (p, a) => this.query.get(p, a.objectType, a.id),
      }],
      ['ontology_search', {
        description: 'Filtered, ordered, paged search over one object type.',
        inputSchema: {
          type: 'object', additionalProperties: false, required: ['objectType'],
          properties: {
            objectType: { type: 'string' }, filter: FILTER,
            orderBy: { type: 'array', items: { type: 'object', required: ['property'], properties: { property: { type: 'string' }, direction: { enum: ['asc', 'desc'] } } } },
            limit: { type: 'integer', minimum: 1, maximum: QUERY_LIMITS.searchMax, default: QUERY_LIMITS.searchDefault },
            offset: { type: 'integer', minimum: 0 },
          },
        },
        visible: (p) => this.#anyQuery(p),
        run: (p, a) => this.query.search(p, a),
      }],
      ['ontology_neighbors', {
        description: 'Objects directly linked to one object.',
        inputSchema: {
          type: 'object', additionalProperties: false, required: ['from'],
          properties: { from: REF('Start object'), linkTypes: LINK_TYPES, direction: DIRECTION, limit: { type: 'integer', minimum: 1, maximum: QUERY_LIMITS.neighborsMax } },
        },
        visible: (p) => this.#anyQuery(p),
        run: (p, a) => this.query.neighbors(p, a),
      }],
      ['ontology_traverse', {
        description: 'Every object reachable from one object within maxDepth hops, each at its shortest depth with the path that reached it.',
        inputSchema: {
          type: 'object', additionalProperties: false, required: ['from'],
          properties: {
            from: REF('Start object'), linkTypes: LINK_TYPES, direction: DIRECTION, maxDepth: DEPTH(2),
            targetType: { type: 'string', description: 'Only return objects of this type.' },
            limit: { type: 'integer', minimum: 1, maximum: QUERY_LIMITS.traverseMax },
          },
        },
        visible: (p) => this.#anyQuery(p),
        run: (p, a) => this.query.traverse(p, a),
      }],
      ['ontology_paths', {
        description: 'Every simple link path between two objects, shortest first.',
        inputSchema: {
          type: 'object', additionalProperties: false, required: ['from', 'to'],
          properties: {
            from: REF('Start object'), to: REF('End object'), linkTypes: LINK_TYPES, direction: DIRECTION, maxDepth: DEPTH(4),
            limit: { type: 'integer', minimum: 1, maximum: QUERY_LIMITS.pathsMax },
          },
        },
        visible: (p) => this.#anyQuery(p),
        run: (p, a) => this.query.paths(p, a),
      }],
      ['ontology_metric', {
        description: 'Compute a governed metric (one canonical definition per name), optionally grouped and narrowed. Never compute KPIs by hand; use this.',
        inputSchema: {
          type: 'object', additionalProperties: false, required: ['metric'],
          properties: { metric: { type: 'string' }, groupBy: { type: 'array', items: { type: 'string' }, maxItems: 8 }, filter: FILTER },
        },
        visible: (p) => [...this.registry.metrics.keys()].some((m) => this.policy.has(p, `metric:${m}`)),
        run: (p, a) => this.query.aggregate(p, a),
      }],
      ['ontology_impact', {
        description: 'Impact analysis: everything downstream of a lineage node (metrics, links, actions, consumers).',
        inputSchema: { type: 'object', additionalProperties: false, required: ['node'], properties: { node: LINEAGE_NODE, maxDepth: { type: 'integer', minimum: 1, maximum: 32 } } },
        visible: (p) => this.policy.has(p, LINEAGE_PERMISSION),
        run: (p, a) => this.#lineage(p).impact(this.#node(a.node), { maxDepth: this.#lineageDepth(a.maxDepth) }),
      }],
      ['ontology_provenance', {
        description: 'Provenance: everything upstream of a lineage node, and the sources it comes from.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['node'], properties: { node: LINEAGE_NODE, maxDepth: { type: 'integer', minimum: 1, maximum: 32 } } },
        visible: (p) => this.policy.has(p, LINEAGE_PERMISSION),
        run: (p, a) => this.#lineage(p).provenance(this.#node(a.node), { maxDepth: this.#lineageDepth(a.maxDepth) }),
      }],
      ['ontology_action', {
        description: 'Run a governed action. Set dryRun: true to get the planned changes without committing (and without an audit entry). Committed, denied and rejected attempts are audited.',
        inputSchema: () => this.#actionSchema(),
        visible: (p) => this.#runnableActions(p).length > 0,
        run: (p, a) => this.#runAction(p, a),
      }],
    ]);
  }

  #anyQuery(p) {
    return [...this.registry.objectTypes.keys()].some((t) => this.policy.has(p, `query:${t}`));
  }

  #runnableActions(p) {
    return this.actions ? this.actions.listActionTypes().filter((d) => this.policy.has(p, d.permission)) : [];
  }

  #lineage(p) {
    if (!this.policy.has(p, LINEAGE_PERMISSION)) fail('policy_denied', `${p.id} lacks ${LINEAGE_PERMISSION}`);
    return this.registry.lineage;
  }

  #node(n) {
    if (typeof n !== 'string' || n.length > 300) fail('invalid_request', 'node must be a lineage node string');
    return n;
  }

  #lineageDepth(d) {
    if (d === undefined) return 32;
    if (!Number.isSafeInteger(d) || d < 1 || d > 32) fail('invalid_request', 'maxDepth must be an integer from 1 to 32');
    return d;
  }

  #actionSchema() {
    const names = this.actions ? this.actions.listActionTypes().map((d) => d.name) : [];
    return {
      type: 'object', additionalProperties: false, required: ['action', 'parameters'],
      properties: {
        action: { enum: names, description: 'See ontology_describe for each action\'s parameters.' },
        parameters: { type: 'object' },
        dryRun: { type: 'boolean', default: false },
      },
    };
  }

  #runAction(p, a) {
    if (!this.actions) fail('not_found', 'no actions are configured');
    if (typeof a.action !== 'string') fail('invalid_request', 'action must be a string');
    if (a.dryRun !== undefined && typeof a.dryRun !== 'boolean') fail('invalid_request', 'dryRun must be a boolean');
    const res = this.actions.apply(p, a.action, a.parameters ?? {}, { dryRun: a.dryRun === true });
    if (!res.dryRun && this.onCommit) this.onCommit(res);
    return res;
  }

  /** What this principal may see and do. */
  describe(principalInput) {
    const p = normalizePrincipal(principalInput);
    const r = this.registry;
    const objectTypes = [...r.objectTypes.values()]
      .filter((ot) => this.policy.has(p, `query:${ot.name}`))
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((ot) => ({
        name: ot.name, version: ot.version, description: ot.description ?? null, primaryKey: ot.primaryKey,
        tags: ot.tags ?? [], deprecated: ot.deprecated ?? null,
        properties: Object.fromEntries(Object.entries(ot.properties)
          .filter(([k]) => this.policy.canRead(p, ot.name, k))
          .map(([k, v]) => [k, { type: v.type, ...(v.values ? { values: v.values } : {}), ...(v.required ? { required: true } : {}) }])),
      }));
    const seen = new Set(objectTypes.map((o) => o.name));
    const linkTypes = [...r.linkTypes.values()]
      .filter((lt) => seen.has(lt.sourceType) && seen.has(lt.targetType))
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((lt) => ({ name: lt.name, sourceType: lt.sourceType, targetType: lt.targetType, cardinality: lt.cardinality, directional: lt.directional }));
    const metrics = [...r.metrics.values()]
      .filter((m) => this.policy.has(p, `metric:${m.name}`))
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((m) => ({ name: m.name, version: m.version, description: m.description ?? null, objectType: m.objectType, aggregation: m.aggregation, unit: m.unit ?? null }));
    const actions = this.#runnableActions(p).map((d) => ({
      name: d.name, version: d.version, objectType: d.objectType, description: d.description ?? null,
      parameters: {
        type: 'object', additionalProperties: false,
        required: Object.entries(d.parameters).filter(([, v]) => v.required).map(([k]) => k),
        properties: Object.fromEntries(Object.entries(d.parameters).map(([k, v]) => [k, paramSchema(v)])),
      },
    }));
    return { principal: p.id, objectTypes, linkTypes, metrics, actions, lineage: this.policy.has(p, LINEAGE_PERMISSION) };
  }

  /** MCP-style tool descriptors this principal may use. */
  listTools(principalInput) {
    const p = normalizePrincipal(principalInput);
    const out = [];
    for (const [name, t] of this.tools) {
      if (!t.visible(p)) continue;
      const inputSchema = typeof t.inputSchema === 'function' ? t.inputSchema() : t.inputSchema;
      out.push({ name, description: t.description, inputSchema: JSON.parse(JSON.stringify(inputSchema)) });
    }
    return out;
  }

  /**
   * Call one tool. Never throws for OntologyError: the result is
   * { ok: false, error: { code, message, audit? } }. Unexpected errors are
   * reported as internal_error without their message.
   */
  callTool(principalInput, name, args = {}) {
    try {
      const p = normalizePrincipal(principalInput);
      const t = this.tools.get(name);
      if (!t) fail('unknown_tool', `unknown tool: ${String(name).slice(0, 64)}`);
      if (!plain(args)) fail('invalid_request', 'arguments must be an object');
      if (!t.visible(p)) fail('policy_denied', `${p.id} may not use ${name}`);
      return { ok: true, result: JSON.parse(JSON.stringify(t.run(p, args))) };
    } catch (e) {
      if (e instanceof OntologyError) {
        const error = { code: e.code, message: e.message };
        if (e.audit) error.audit = { seq: e.audit.seq, hash: e.audit.hash, outcome: e.audit.outcome };
        return { ok: false, error };
      }
      return { ok: false, error: { code: 'internal_error', message: 'internal error' } };
    }
  }
}

// ---- HTTP -------------------------------------------------------------------

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readJson(req, max) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max) { reject(new OntologyError('payload_too_large', `body over ${max} bytes`)); return; }
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > max) { done = true; reject(new OntologyError('payload_too_large', `body over ${max} bytes`)); req.resume(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(text)); } catch { reject(new OntologyError('invalid_request', 'body is not valid JSON')); }
    });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

/**
 * Node http handler for the agent surface, mounted under `prefix` (default /ontology).
 *
 *   GET  {prefix}/tools                 -> { tools: [...] } for the caller
 *   POST {prefix}/tools/{name}          body = tool arguments -> tool result
 *   GET  {prefix}/schema                -> ontology_describe
 *   GET  {prefix}/objects/{Type}/{id}   -> ontology_get
 *   POST {prefix}/search                -> ontology_search
 *   POST {prefix}/metrics/{name}        body { groupBy?, filter? } -> ontology_metric
 *   POST {prefix}/actions/{name}[?dryRun=1]  body = action parameters -> ontology_action
 *
 * authenticate(req) must return a principal ({ id, roles, attributes }) or
 * null (401). It is required: the handler has no anonymous mode. Responses
 * are { ok, result } / { ok, error } with an HTTP status from statusForCode.
 * Returns false (without responding) for paths outside the prefix so it can
 * sit in front of other handlers.
 */
export function createOntologyHttpHandler(surface, { authenticate, prefix = '/ontology', maxBodyBytes = AGENT_HTTP_LIMITS.maxBodyBytes } = {}) {
  if (typeof authenticate !== 'function') throw new TypeError('authenticate(req) is required');
  if (!/^\/[A-Za-z0-9/_-]*[A-Za-z0-9_-]$/.test(prefix)) throw new TypeError('bad prefix');
  const reply = (res, out) => send(res, out.ok ? 200 : statusForCode(out.error.code), out);
  const err = (res, code, message) => send(res, statusForCode(code), { ok: false, error: { code, message } });
  // Path ids are strings; an integer primary key is matched as an integer.
  const pathId = (type, id) => {
    const ot = surface.registry.objectTypes.get(type);
    return ot && ot.properties[ot.primaryKey]?.type === 'integer' && /^-?\d{1,15}$/.test(id) ? Number(id) : id;
  };

  return async function ontologyHttpHandler(req, res) {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { err(res, 'invalid_request', 'bad url'); return true; }
    const path = url.pathname;
    if (path !== prefix && !path.startsWith(`${prefix}/`)) return false;
    let segs;
    try { segs = path.slice(prefix.length).split('/').filter(Boolean).map(decodeURIComponent); } catch { err(res, 'invalid_request', 'bad path encoding'); return true; }

    let principal;
    try { principal = await authenticate(req); } catch { principal = null; }
    if (!principal) { res.setHeader('www-authenticate', 'Bearer realm="ontology"'); err(res, 'unauthenticated', 'authentication required'); return true; }

    const method = req.method;
    let body = {};
    if (method === 'POST') {
      const ct = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (ct !== 'application/json') { err(res, 'unsupported_media_type', 'content-type must be application/json'); return true; }
      try { body = await readJson(req, maxBodyBytes); } catch (e) {
        if (e instanceof OntologyError) err(res, e.code, e.message); else err(res, 'invalid_request', 'could not read body');
        return true;
      }
      if (!plain(body)) { err(res, 'invalid_request', 'body must be a JSON object'); return true; }
    } else if (method !== 'GET') {
      res.setHeader('allow', 'GET, POST');
      err(res, 'method_not_allowed', 'use GET or POST');
      return true;
    }

    const route = `${method} ${segs[0] ?? ''}`;
    const call = (name, args) => reply(res, surface.callTool(principal, name, args));
    if (route === 'GET tools' && segs.length === 1) {
      try { send(res, 200, { ok: true, result: { tools: surface.listTools(principal) } }); } catch (e) {
        if (e instanceof OntologyError) err(res, e.code, e.message); else err(res, 'internal_error', 'internal error');
      }
    } else if (route === 'POST tools' && segs.length === 2) call(segs[1], body);
    else if (route === 'GET schema' && segs.length === 1) call('ontology_describe', {});
    else if (route === 'GET objects' && segs.length === 3) call('ontology_get', { objectType: segs[1], id: pathId(segs[1], segs[2]) });
    else if (route === 'POST search' && segs.length === 1) call('ontology_search', body);
    else if (route === 'POST metrics' && segs.length === 2) call('ontology_metric', { ...body, metric: segs[1] });
    else if (route === 'POST actions' && segs.length === 2) {
      const dry = url.searchParams.get('dryRun');
      if (dry !== null && !['1', 'true', '0', 'false'].includes(dry)) { err(res, 'invalid_request', 'dryRun must be 1/true or 0/false'); return true; }
      call('ontology_action', { action: segs[1], parameters: body, dryRun: dry === '1' || dry === 'true' });
    } else err(res, 'not_found', 'no such route');
    return true;
  };
}
