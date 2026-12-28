// Standalone ontology service: loads (or seeds) the persisted ontology, opens the
// hash-chained audit log and serves the agent HTTP surface on loopback only.
//
// Authentication: callers send "Authorization: Bearer <token>". The principals file
// (JSON) holds only the SHA-256 of each token, never the token itself:
//   { "principals": [ { "tokenSha256": "<64 hex>", "id": "agent:copilot", "roles": ["agent_readonly"], "attributes": {} } ] }
// Tokens are compared in constant time; unknown, malformed or missing tokens get 401.
// See docs/ONTOLOGY.md ("Running the service").
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync, mkdirSync, statSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { OntologyRegistry } from './registry.mjs';
import { QueryEngine } from './query.mjs';
import { ActionEngine, AuditLog, normalizePrincipal } from './actions.mjs';
import { OntologyAgentSurface, createOntologyHttpHandler } from './agent.mjs';
import { saveOntology, loadOntology } from './persistence.mjs';
import { seedDomain, seedDomainActions, seedDomainLineage, DOMAIN_POLICY } from './domain.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
const TOKEN = /^[A-Za-z0-9._~+/=-]{16,512}$/;

/** Parse the principals document into a Map(tokenSha256 -> frozen principal). */
export function loadPrincipals(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { throw new TypeError('principals file is not JSON'); }
  if (!doc || !Array.isArray(doc.principals)) throw new TypeError('principals file needs a "principals" array');
  const map = new Map();
  const ids = new Set();
  for (const entry of doc.principals) {
    // A raw secret in this file defeats the hash-only design: refuse it instead of ignoring it.
    for (const k of Object.keys(entry ?? {})) {
      if (!['tokenSha256', 'id', 'roles', 'attributes'].includes(k)) throw new TypeError(`unknown principal field "${k}" (store only tokenSha256)`);
    }
    const hash = String(entry?.tokenSha256 ?? '').toLowerCase();
    if (!HEX64.test(hash)) throw new TypeError('each principal needs a 64-hex tokenSha256');
    if (map.has(hash)) throw new TypeError('duplicate tokenSha256');
    const principal = normalizePrincipal({ id: entry.id, roles: entry.roles, attributes: entry.attributes });
    if (ids.has(principal.id)) throw new TypeError('duplicate principal id');
    ids.add(principal.id);
    map.set(hash, principal);
  }
  return map;
}

/** authenticate(req) -> principal | null, from a bearer token. */
export function bearerAuthenticator(principals) {
  const entries = [...principals].map(([hash, p]) => [Buffer.from(hash, 'hex'), p]);
  return (req) => {
    const m = /^Bearer ([^\s]+)$/.exec(String(req.headers.authorization ?? ''));
    if (!m || !TOKEN.test(m[1])) return null;
    const digest = createHash('sha256').update(m[1]).digest();
    let found = null;
    for (const [hash, p] of entries) if (timingSafeEqual(hash, digest)) found = p; // no early exit
    return found;
  };
}

/**
 * Build the service pieces. dataDir holds ontology.json and audit.jsonl.
 * Returns { registry, surface, audit, handler, save }.
 */
export function createOntologyService({ dataDir, principals, now } = {}) {
  if (!dataDir || typeof dataDir !== 'string') throw new TypeError('dataDir is required');
  if (!(principals instanceof Map) || principals.size === 0) throw new TypeError('at least one principal is required');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // mkdir's mode only applies on creation; tighten a pre-existing directory holding audit and ontology data.
  if (process.platform !== 'win32') chmodSync(dataDir, 0o700);
  const file = join(dataDir, 'ontology.json');
  const opts = now ? { now } : {};
  let registry = loadOntology(file, opts);
  if (!registry) {
    registry = seedDomainLineage(seedDomain(new OntologyRegistry(opts)));
    saveOntology(file, registry);
  }
  const audit = AuditLog.open(join(dataDir, 'audit.jsonl'));
  const actions = seedDomainActions(new ActionEngine(registry, { policy: DOMAIN_POLICY, audit }));
  const query = new QueryEngine(registry, { policy: actions.policy });
  const save = () => saveOntology(file, registry);
  const surface = new OntologyAgentSurface({ registry, query, actions, onCommit: save });
  const handler = createOntologyHttpHandler(surface, { authenticate: bearerAuthenticator(principals) });
  return { registry, surface, audit, handler, save };
}

/** Refuse a principals file that group/other users can write (it controls who may run actions). */
export function assertPrincipalsFileMode(file) {
  const st = statSync(file);
  if (!st.isFile()) throw new Error('principals file must be a regular file');
  if (st.size > 1_048_576) throw new Error('principals file is too large');
  if (process.platform === 'win32') return;
  if (st.mode & 0o022) throw new Error('principals file must not be group- or world-writable');
}

/** Start the service on 127.0.0.1 (never another interface). Resolves to the http.Server. */
export async function startOntologyService({ dataDir, principalsFile, port = 0 } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('port must be an integer in 0..65535');
  assertPrincipalsFileMode(principalsFile);
  const principals = loadPrincipals(readFileSync(principalsFile, 'utf8'));
  const { handler } = createOntologyService({ dataDir, principals });
  const server = createServer(async (req, res) => {
    try {
      if (await handler(req, res)) return;
    } catch {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      return res.end('{"error":"internal_error"}');
    }
    res.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end('{"error":"not_found"}');
  });
  // Slow-client limits: bound header/body time and keep-alive so idle sockets cannot pile up.
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 128;
  await new Promise((ok, bad) => { server.once('error', bad); server.listen(port, '127.0.0.1', ok); });
  return server;
}

/** Stop accepting connections, drop idle keep-alives, and force-close stragglers after graceMs. Resolves once closed. */
export function shutdownOntologyService(server, { graceMs = 5000 } = {}) {
  return new Promise((ok) => {
    const timer = setTimeout(() => server.closeAllConnections(), graceMs);
    timer.unref();
    server.close(() => { clearTimeout(timer); ok(); });
    server.closeIdleConnections();
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dataDir = process.env.ONTOLOGY_DATA_DIR;
  const principalsFile = process.env.ONTOLOGY_PRINCIPALS_FILE;
  if (!dataDir || !principalsFile) { console.error('set ONTOLOGY_DATA_DIR and ONTOLOGY_PRINCIPALS_FILE'); process.exit(2); }
  const server = await startOntologyService({ dataDir, principalsFile, port: Number(process.env.ONTOLOGY_PORT ?? 8788) });
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => shutdownOntologyService(server).then(() => process.exit(0)));
  console.log(`ontology service on 127.0.0.1:${server.address().port}`);
}
