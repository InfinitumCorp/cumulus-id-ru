import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startOntologyService } from '../tools/ontology/service.mjs';

for (const port of [NaN, -1, 65536, 1.5, '80']) {
  test(`startOntologyService rejects invalid port ${String(port)}`, async () => {
    await assert.rejects(() => startOntologyService({ dataDir: '/nonexistent-unused', principalsFile: '/nonexistent-unused', port }), RangeError);
  });
}
