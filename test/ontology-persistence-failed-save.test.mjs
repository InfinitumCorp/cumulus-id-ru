import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OntologyRegistry, saveOntology } from '../tools/ontology.mjs';

test('persistence: a failed save leaves the previous file intact and no temp files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'ontology.json');
  saveOntology(file, new OntologyRegistry());
  const before = readFileSync(file, 'utf8');
  assert.throws(() => saveOntology(file, new OntologyRegistry(), { fsync: () => { throw new Error('disk full'); } }), /disk full/);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.deepEqual(readdirSync(dir), ['ontology.json']);
});

test('persistence: saving over a directory fails without leaving temp files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'onto-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'target'); mkdirSync(target);
  writeFileSync(join(target, 'keep'), 'x');
  assert.throws(() => saveOntology(target, new OntologyRegistry()));
  assert.deepEqual(readdirSync(dir), ['target']);
  assert.deepEqual(readdirSync(target), ['keep']);
});
