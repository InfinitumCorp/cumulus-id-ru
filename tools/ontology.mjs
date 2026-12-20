// Entry point for the cumulus-id ontology layer. See docs/ONTOLOGY.md.
export * from './ontology/registry.mjs';
export { LineageGraph, LINEAGE_KINDS, parseNode } from './ontology/lineage.mjs';
export { saveOntology, loadOntology, serializeOntology, deserializeOntology, FILE_FORMAT } from './ontology/persistence.mjs';
export {
  ActionEngine, AuditLog, Policy, PARAM_TYPES, AUDIT_GENESIS, normalizePrincipal, permissionCovers, verifyAuditChain,
} from './ontology/actions.mjs';
export { QueryEngine, QUERY_LIMITS, DIRECTIONS } from './ontology/query.mjs';
export {
  OntologyAgentSurface, createOntologyHttpHandler, statusForCode, LINEAGE_PERMISSION, AGENT_HTTP_LIMITS,
} from './ontology/agent.mjs';
export {
  seedDomain, seedDomainLineage, seedDomainActions, DOMAIN_OBJECT_TYPES, DOMAIN_LINK_TYPES, DOMAIN_METRICS,
  DOMAIN_LINEAGE_SOURCE, DOMAIN_ACTION_TYPES, DOMAIN_POLICY,
} from './ontology/domain.mjs';
