// Entry point for the cumulus-id ontology layer. See docs/ONTOLOGY.md.
export * from './ontology/registry.mjs';
export { saveOntology, loadOntology, serializeOntology, deserializeOntology, FILE_FORMAT } from './ontology/persistence.mjs';
export { seedDomain, DOMAIN_OBJECT_TYPES, DOMAIN_LINK_TYPES, DOMAIN_METRICS } from './ontology/domain.mjs';
