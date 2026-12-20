# Ontology Registry

The ontology registry provides a semantic object and relationship layer (Unity Catalog style).
It uses a TypeScript-compatible structure for defining objects, links, and metrics.

## Schema
- ObjectTypes: (type, primary_key, schema_version)
- LinkTypes: (name, source_type, target_type, cardinality)
- Metrics: (name, definition, canonical_computation)

```typescript
// Proposed structure for ontology definitions
interface ObjectType {
    name: string;
    version: string;
    properties: Record<string, string>;
}
```
