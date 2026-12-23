import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const unit = readFileSync(new URL('../docs/ontology-service.example.service', import.meta.url), 'utf8');
const svc = readFileSync(new URL('../tools/ontology/service.mjs', import.meta.url), 'utf8');

test('example unit sets every env var the service reads', () => {
  for (const name of ['ONTOLOGY_DATA_DIR', 'ONTOLOGY_PRINCIPALS_FILE', 'ONTOLOGY_PORT']) {
    assert.ok(svc.includes(name), `${name} read by service`);
    assert.match(unit, new RegExp(`Environment=${name}=`));
  }
});

test('example unit runs the service entrypoint hardened and without secrets', () => {
  assert.match(unit, /ExecStart=.*tools\/ontology\/service\.mjs/);
  assert.match(unit, /NoNewPrivileges=true/);
  assert.match(unit, /ProtectSystem=strict/);
  assert.doesNotMatch(unit, /token|secret|password/i);
});
