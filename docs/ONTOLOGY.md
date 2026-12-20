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

## Lineage and impact analysis (`tools/ontology/lineage.mjs`, `registry.lineage`)

Nodes are strings `kind:name[#field]`: `source:` (external dataset/table; `#column` for a
column), `transform:` (job, view or function), `object:Type[#property]`, `link:LinkType`,
`metric:name`, `action:name` and `consumer:name` (agent, dashboard, export). Ontology nodes must
exist in the registry.

`registry.lineage.addEdge({ from, to, actor, description })` records that data flows from
`from` to `to`, stamped with the registry clock and the actor; `removeEdge` takes it away. Every
add and remove is also appended to `lineage.log`. Edges are refused when they point into a source,
out of a consumer, from a node to itself, between a field and its own object, are duplicates, or
would create a cycle (checked through field and derived edges too).

Edges **into metrics and link types are never recorded by hand**. They are derived live from the
governed definitions: a metric depends on the rows of its object type and on each property it
aggregates or filters on; a link type depends on its two object types. When a metric definition
changes, its lineage changes with it.

Object vs field level: an object node contains its property nodes, so impact from an object (or
from a table feeding it) reaches every property. A property inherits its object's explicit
edges (a consumer reading the whole `Session` reads `Session.status`) but not the object's
row-set dependency (an unfiltered count depends on no single property).

- `impact(node, { maxDepth = 32 })` returns `{ downstream, consumers, metrics, objects, links }`.
  Each downstream entry has `depth`, the relation of its last hop and one shortest `path`.
  `consumers` lists the affected agents, dashboards and actions.
- `provenance(node)` returns `{ upstream, sources }`. It is conservative: an object's upstream
  includes the sources of its fields.
- `outgoing(node)` / `incoming(node)` return single-hop neighbours.

Governance: a property cannot be dropped from its object type while a lineage edge or a metric
still uses it (`incompatible_change`). Lineage is saved in the registry state (`state.lineage`).
On load, every edge is added again through the same checks, so a dangling or cyclic edge in an
edited file is refused. Snapshots written before lineage existed still load, with an empty graph.

`seedDomainLineage(registry)` records only what this repo can show: every domain object type comes
from the deployed Postgres database `source:postgres.cumulus_id`, the one named in
`scripts/setup.sh`. Table- and column-level edges come later, once the app's schema is mapped.

## Actions, policies and audit (`tools/ontology/actions.mjs`)

`new ActionEngine(registry, { policy, audit })` holds Action Types. An action is bound to one
Object Type and its target is a required `objectRef` parameter (`targetParam`). Definitions are
data only. They never contain code.

- **Parameters**: `string` (maxLength up to 1000), `integer`, `number`, `boolean`,
  `timestamp`, `enum` and `objectRef` (the object must exist). Unknown, missing or mistyped
  parameters are refused with `invalid_parameters`.
- **Preconditions**: the same filter clauses metrics use, checked on the target object
  (`precondition_failed`).
- **Edits**:
  - `set`: changes a property of the target.
  - `setLinked`: changes the objects linked from the target, optionally filtered with `where`.
  - `link` / `unlink`: the endpoints are `'target'` or `{ param }`.
  - A value is a literal, `{ param }` or `{ now: true }`.
  - Types are checked when the action is registered. The primary key cannot be edited.
- **Versions**: an action's version goes up when its definition changes. Each audit entry
  records the definition's `actionHash`.

`Policy` (RBAC + ABAC):

- `roles` map role names to permissions. A permission may end in `:*`, and `*` grants
  everything.
- `rowRules` require that `object[property]` match the principal's `attributes[attribute]`,
  unless the principal holds `unlessPermission`. For example, a member may revoke only sessions
  whose `accountId` is their own.
- `forbidSelf` on an action refuses a target equal to the principal's own attribute. This is how
  `grant_role` stops self-grants.
- `columnRules` name the permission needed to `write` (or `read`) one property. Write rules are
  checked against every property the plan changes, including cascaded ones.
- Properties classified `personal` also need `read:personal`. `policy.redact()` removes the
  properties a reader may not see.

`apply(principal, name, params, { dryRun })` checks these steps in order:

1. Permission.
2. Parameters.
3. Target.
4. Row policy.
5. Preconditions.
6. Plan.
7. Column policy.

It then writes through the registry's own validation (schema, cardinality, duplicates). If one
write fails, the writes before it are undone. A dry run does the same work, returns
`{ outcome: 'planned', changes }` and undoes it. A dry run writes no audit entry.

**Audit log** (`AuditLog`):

- Every non-dry attempt by a valid principal is appended as `committed`, `denied`
  (`policy_denied`) or `rejected`. The error carries the entry in `err.audit`.
- Each entry has `seq`, `prevHash` and the SHA-256 of its canonical body. Editing, dropping or
  reordering any entry fails `verify()` (`invalid_audit`). Entries are frozen.
- `AuditLog.open(path)` keeps one JSON line per entry. The file is mode 0600 and fsynced before
  an entry is accepted. Opening refuses a file whose chain does not verify or whose last line is
  incomplete.
- The audit log is kept separate from the registry snapshot. Action and policy definitions are
  code (`seedDomainActions`, `DOMAIN_POLICY`), not snapshot state.

Seeded actions:

| Action | Target | Precondition | Edits |
| --- | --- | --- | --- |
| `revoke_session` | Session | status active | status revoked, revokedAt now |
| `grant_role` | Account | status active, not self | link Account-has-Role to `roleId` |
| `disable_account` | Account | status not disabled | status disabled; active sessions revoked |

`disable_account` requires a `reason`.

Seeded roles:

| Role | Permissions |
| --- | --- |
| `security_admin` | Revoke and disable on any account, read personal data, write the status columns, query and aggregate everything |
| `access_admin` | `grant_role` on any account; query Identity, Account, Role, Organization |
| `member` | Revoke own sessions only; query own Account, Session, Credential, LoginAttempt rows |
| `agent_readonly` | Query and aggregate everything except `personal` properties; no actions |

Lineage `action:` nodes are not yet derived from action definitions. Record them as explicit
edges for now.

## Query engine (`tools/ontology/query.mjs`)

`new QueryEngine(registry, { policy })` answers reads for people and agents. It uses the same
`Policy` as actions. Every call takes a principal first.

| Call | Does |
| --- | --- |
| `get(p, type, id)` | One object, redacted. Missing and hidden objects both give `not_found` |
| `search(p, { objectType, filter, orderBy, limit, offset })` | Filtered, ordered, paged search. Returns `{ total, items, nextOffset }` |
| `neighbors(p, { from, linkTypes, direction, limit })` | Objects one link away |
| `traverse(p, { from, maxDepth, linkTypes, direction, targetType, limit })` | Breadth-first expansion. Each object appears once, at its shortest depth, with its path |
| `paths(p, { from, to, maxDepth, linkTypes, direction, limit })` | Every simple path between two objects, shortest first |
| `aggregate(p, { metric, groupBy, filter })` | A governed metric, grouped by properties |

- `from` and `to` are `{ objectType, id }`. `direction` is `out` (source to target), `in` or
  `both` (the default). Link types with `directional: false` are followed either way.
- Filters use the metric filter clauses (`eq ne in gt gte lt lte exists`). Malformed queries give
  `invalid_query`.
- Limits: `limit` up to 500 for search (default 50) and 1000 for traversal. `maxDepth` runs 1
  to 6. `paths` returns at most 100 paths. A traversal that expands more than 100 000 edges
  fails with `query_too_large`.
- Ordering is deterministic. `orderBy` comes first, then the primary key, and missing values
  sort last.

Policy:

- Reading type `T` needs `query:T`. Row rules whose permission covers `query:T` hide rows. In the
  seeded policy, a principal without `scope:read_any_account` sees only rows for its own
  `accountId`. Traversal never passes through hidden objects or through types the principal
  cannot query.
- Results are redacted with `policy.redact()`. Filtering, ordering or grouping on a property the
  principal cannot read is refused with `policy_denied`, so a filter cannot be used to probe a
  hidden value.
- `aggregate` needs `metric:<name>`. Rows the principal cannot see are left out of the count.
  Extra filters can only narrow the metric's canonical filter.

Indexes: link adjacency and per-property equality indexes (used for `eq` and `in` filters) are
built on first use. They are dropped whenever `registry.revision` changes. Every object or link
write bumps the revision, including action commits and undos, so a query never reads a stale
index. The engine reads the live registry, so it works the same on a registry loaded with
`loadOntology`.

## Extending

Add the type, link or metric to `tools/ontology/domain.mjs` (or register it at runtime), then add
a test in `test/ontology-domain.test.mjs`. Errors are `OntologyError` with a `code`:
`invalid_definition`, `secret_property`, `incompatible_change`, `deprecated`, `not_found`,
`invalid_object`, `duplicate_link`, `cardinality`, `invalid_query`, `invalid_snapshot`,
`write_failed`, `invalid_lineage`, `duplicate_lineage`, `lineage_cycle`, `invalid_policy`,
`invalid_principal`, `invalid_parameters`, `policy_denied`, `precondition_failed`, `invalid_audit`,
`query_too_large`.

## Still to build

An agent surface (MCP-style tool descriptors and an HTTP handler) over queries and actions, and
lineage derived from action definitions.
