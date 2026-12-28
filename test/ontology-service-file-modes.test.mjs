import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOntologyService, loadPrincipals } from '../tools/ontology/service.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const principals = () => loadPrincipals(JSON.stringify({ principals: [
  { tokenSha256: sha('test-token-security-admin-0001'), id: 'u:sec', roles: ['security_admin'] },
] }));

test('service: data dir is 0700 (even if pre-existing) and ontology file is 0600', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-modes-'));
  try {
    chmodSync(dir, 0o755); // pre-existing, too permissive
    const svc = createOntologyService({ dataDir: dir, principals: principals() });
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'ontology.json')).mode & 0o777, 0o600);
    // audit file is created lazily on first append; when present it must be private too
    const audit = join(dir, 'audit.jsonl');
    if (existsSync(audit)) assert.equal(statSync(audit).mode & 0o777, 0o600);
    assert.ok(svc.registry);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
