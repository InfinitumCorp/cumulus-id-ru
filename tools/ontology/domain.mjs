// The Cumulus://ID Russia domain, registered into an OntologyRegistry.
// Credential holds metadata only: no key material, secrets or codes
// (the registry refuses secret-looking properties on every type).

const status = (...values) => ({ type: 'enum', values, required: true });
const ts = (required = false) => ({ type: 'timestamp', required });
const str = (required = false, classification) => ({ type: 'string', required, ...(classification ? { classification } : {}) });

export const DOMAIN_OBJECT_TYPES = [
  {
    name: 'Identity', primaryKey: 'id', tags: ['domain:identity', 'pii'],
    description: 'A person known to the issuer (one OIDC subject).',
    properties: { id: str(true), displayName: str(false, 'personal'), status: status('active', 'disabled'), createdAt: ts(true) },
  },
  {
    name: 'Account', primaryKey: 'id', tags: ['domain:identity'],
    description: 'A sign-in account on ru-id.cumuluscloud.app.',
    properties: {
      id: str(true), identityId: str(true), status: status('active', 'locked', 'disabled'),
      createdAt: ts(true), lastLoginAt: ts(), failedLoginCount: { type: 'integer' },
    },
  },
  {
    name: 'Session', primaryKey: 'id', tags: ['domain:session'],
    description: 'A browser or OIDC session issued to an account.',
    properties: {
      id: str(true), accountId: str(true), status: status('active', 'revoked', 'expired'),
      startedAt: ts(true), expiresAt: ts(true), lastSeenAt: ts(), revokedAt: ts(),
    },
  },
  {
    name: 'Device', primaryKey: 'id', tags: ['domain:session'],
    description: 'A device or authenticator seen at sign-in.',
    properties: {
      id: str(true), kind: { type: 'enum', values: ['desktop', 'mobile', 'tablet', 'security_key', 'unknown'], required: true },
      userAgentFamily: str(), firstSeenAt: ts(true),
    },
  },
  {
    name: 'Credential', primaryKey: 'id', tags: ['domain:auth', 'metadata-only'],
    description: 'Credential metadata (passkey, TOTP, recovery codes). Never the secret itself.',
    metadata: { secretMaterial: false },
    properties: {
      id: str(true), accountId: str(true), kind: { type: 'enum', values: ['passkey', 'totp', 'recovery_codes'], required: true },
      status: status('active', 'revoked'), createdAt: ts(true), lastUsedAt: ts(), label: str(),
    },
  },
  {
    name: 'Organization', primaryKey: 'id', tags: ['domain:org'],
    properties: { id: str(true), name: str(true), createdAt: ts(true) },
  },
  {
    name: 'Role', primaryKey: 'id', tags: ['domain:access'],
    properties: { id: str(true), name: str(true), description: str() },
  },
  {
    name: 'LoginAttempt', primaryKey: 'id', tags: ['domain:auth', 'event'],
    description: 'One sign-in attempt; source for the failed_logins metric.',
    properties: {
      id: str(true), accountId: str(), at: ts(true),
      outcome: { type: 'enum', values: ['success', 'failure'], required: true },
      method: { type: 'enum', values: ['passkey', 'totp', 'recovery_code'] },
    },
  },
];

export const DOMAIN_LINK_TYPES = [
  { name: 'Identity-has-Account', sourceType: 'Identity', targetType: 'Account', cardinality: 'one-to-many' },
  { name: 'Account-member_of-Organization', sourceType: 'Account', targetType: 'Organization', cardinality: 'many-to-many' },
  { name: 'Account-has-Role', sourceType: 'Account', targetType: 'Role', cardinality: 'many-to-many' },
  { name: 'Session-on-Device', sourceType: 'Session', targetType: 'Device', cardinality: 'many-to-one' },
  { name: 'Account-has-Session', sourceType: 'Account', targetType: 'Session', cardinality: 'one-to-many' },
  { name: 'Account-has-Credential', sourceType: 'Account', targetType: 'Credential', cardinality: 'one-to-many' },
];

export const DOMAIN_METRICS = [
  {
    name: 'active_sessions', objectType: 'Session', aggregation: 'count', unit: 'sessions',
    description: 'Sessions whose status is active.',
    filter: [{ property: 'status', op: 'eq', value: 'active' }],
  },
  {
    name: 'failed_logins', objectType: 'LoginAttempt', aggregation: 'count', unit: 'attempts',
    description: 'Sign-in attempts that failed.',
    filter: [{ property: 'outcome', op: 'eq', value: 'failure' }],
  },
];

export function seedDomain(registry) {
  for (const t of DOMAIN_OBJECT_TYPES) registry.registerObjectType(t);
  for (const l of DOMAIN_LINK_TYPES) registry.registerLinkType(l);
  for (const m of DOMAIN_METRICS) registry.registerMetric(m);
  return registry;
}

// Object-level lineage for the seeded domain. The deployed app keeps its data
// in the Postgres database named in scripts/setup.sh (DATABASE_URL ...
// /cumulus_id). Table- and column-level edges are added when the app's
// schema is mapped; nothing more specific is claimed here.
export const DOMAIN_LINEAGE_SOURCE = 'source:postgres.cumulus_id';

export function seedDomainLineage(registry, { actor = 'seed' } = {}) {
  for (const t of DOMAIN_OBJECT_TYPES) {
    const key = JSON.stringify([DOMAIN_LINEAGE_SOURCE, `object:${t.name}`]);
    if (registry.lineage.edges.has(key)) continue;
    registry.lineage.addEdge({
      from: DOMAIN_LINEAGE_SOURCE, to: `object:${t.name}`, actor,
      description: 'Deployed app database (scripts/setup.sh); table mapping not yet recorded.',
    });
  }
  return registry;
}
