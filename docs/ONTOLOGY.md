# Ontology (Databricks / Unity Ontology style)

A semantic layer over the Cumulus://ID Russia data: one place that says which
objects exist, how they connect and how each metric is computed, so tools and
AI agents do not guess. Code: `tools/ontology.mjs` (entry), `tools/ontology/`.
Zero dependencies, plain Node ESM. Tests: `test/ontology*.test.mjs` (run by CI's
`node --test test/*.test.mjs ...`).

Status (2026-12-20): registry, object writes, links with cardinality, metric
evaluation and JSON file persistence are done. Lineage, governed
actions/policies/audit, the query engine (search, traversal) and the agent/HTTP
surface are not built yet.
This layer runs as a library; it is not wired into the pinned `apps/spectre`
service and stores nothing on the server.

## Object Types

`registry.registerObjectType({ name, primaryKey, properties, description?, tags?, metadata? })`

- `name`: PascalCase. `primaryKey`: a `string` or `integer` property (always required).
- `properties`: `{ name: type }` or `{ name: { type, required?, values?, description?, classification? } }`.
  Types: `string`, `integer`, `number`, `boolean`, `timestamp` (ISO-8601 with zone), `enum` (`values`).
  `classification`: `public`, `internal` or `personal`.
- No secret material, ever: a property named like a password, secret, private/signing/API key,
  token, mnemonic or OTP seed, or classified `secret`, is refused (`secret_property`).
- Versioning: the first registration is version 1. Registering the same definition again is a
  no-op; any change is version + 1 and is recorded in `registry.history`
  (`{ kind, name, version, at, change }`). The primary key cannot change. While objects of the type
  are stored, a change may not drop or retype a property, make a property required that some
  object lacks, or shrink an enum below a stored value (`incompatible_change`).
- `deprecateObjectType(name, reason)` bumps the version; deprecated types take no new link types or metrics.
- Returned definitions are frozen.

Writes: `putObject(type, obj)` checks the object against the current schema (unknown
properties, missing required ones, wrong types are `invalid_object`). `null` means absent.
`getObject`, `listObjects`, `deleteObject` (also removes every link touching the object).

## Link Types

`registerLinkType({ name, sourceType, targetType, cardinality?, directional?, description?, tags? })`

- `cardinality`: `one-to-one`, `one-to-many` (a target has at most one source),
  `many-to-one` (a source has at most one target), `many-to-many` (default).
- Source and target types must exist and not be deprecated, and cannot change later. Changing the
  cardinality is refused if the links already stored would break it.
- `link(name, sourceId, targetId)` requires both objects, refuses duplicates (`duplicate_link`)
  and cardinality violations (`cardinality`). `unlink`, `listLinks`.

## Metrics

`registerMetric({ name, objectType, aggregation, property?, filter?, unit?, description?, tags? })`

- One canonical computation per name (snake_case). Changing it is a new version, never a second metric.
- `aggregation`: `count` (no property), `count_distinct`, `sum`/`avg` (numeric), `min`/`max` (numeric or timestamp).
- `filter`: `[{ property, op, value }]`, ops `eq ne in gt gte lt lte exists`; values are type-checked.
  Timestamps compare as instants, whatever their zone offset.
- `computeMetric(name, { groupBy?, filter? })` returns `[{ group, value }]`, sorted by group. An extra
  filter can only narrow the canonical one.

## Seeded domain (`seedDomain(registry)`, `tools/ontology/domain.mjs`)

| Object type | Key properties |
|---|---|
| Identity | id, displayName (personal), status, createdAt |
| Account | id, identityId, status (active/locked/disabled), createdAt, lastLoginAt, failedLoginCount |
| Session | id, accountId, status (active/revoked/expired), startedAt, expiresAt, lastSeenAt, revokedAt |
| Device | id, kind, userAgentFamily, firstSeenAt |
| Credential | id, accountId, kind (passkey/totp/recovery_codes), status, createdAt, lastUsedAt, label. Metadata only. |
| Organization | id, name, createdAt |
| Role | id, name, description |
| LoginAttempt | id, accountId, at, outcome (success/failure), method |

Links: `Identity-has-Account` (one-to-many), `Account-member_of-Organization` (many-to-many),
`Account-has-Role` (many-to-many), `Session-on-Device` (many-to-one),
`Account-has-Session` (one-to-many), `Account-has-Credential` (one-to-many).

Metrics: `active_sessions` = count of Session where status = active;
`failed_logins` = count of LoginAttempt where outcome = failure.

## Persistence (`tools/ontology/persistence.mjs`)

`saveOntology(path, registry)` writes one JSON document `{ format, sha256, state }`, where
`state` is `registry.exportState()` (definitions with versions and timestamps, objects, links,
schema history) in a stable order and `sha256` is the digest of its canonical JSON. The write is
atomic and durable: a random, exclusively created (`O_EXCL`) mode-0600 temp file is written,
fsynced, read back and fully validated, then renamed over the target and the directory fsynced.
A failed write leaves the previous file untouched and no temp file behind.

`loadOntology(path)` returns `null` when the file does not exist (seed a fresh registry), and
otherwise refuses with `invalid_snapshot` (or the underlying validation code) unless the digest
matches **and** `OntologyRegistry.fromState` accepts the state: every definition is re-normalised
and must equal what was stored, every object re-validated against its schema (so a secret-named
field cannot be smuggled in), every link re-checked for endpoints, duplicates and cardinality.
The digest detects corruption, not a deliberate edit (anyone who can write the file can recompute
it); the re-validation is what keeps an edited file inside the rules. Keep the file off the web
root and owner-only. `serializeOntology` / `deserializeOntology` do the same in memory.

## Extending

Add the type, link or metric to `tools/ontology/domain.mjs` (or register it at runtime), then add
a test in `test/ontology-domain.test.mjs`. Errors are `OntologyError` with a `code`:
`invalid_definition`, `secret_property`, `incompatible_change`, `deprecated`, `not_found`,
`invalid_object`, `duplicate_link`, `cardinality`, `invalid_query`, `invalid_snapshot`,
`write_failed`.

## Still to build

Lineage graph and impact analysis, Action Types
(`revoke_session`, `grant_role`, `disable_account`) with RBAC/ABAC, preconditions, dry-run and a
hash-chained audit log, search and link traversal, and an agent surface (tool descriptors / HTTP).
