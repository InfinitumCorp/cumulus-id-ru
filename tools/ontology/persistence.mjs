// File persistence for the ontology registry: one JSON document holding the
// full registry state plus a SHA-256 digest of its canonical form.
//
// Writes are atomic and durable: a random, exclusively created 0600 temp file
// is written, fsynced, renamed over the target and the directory fsynced, so
// a crash leaves either the old file or the new one, never a torn mix.
// Reads verify the digest and then re-validate everything (fromState), so a
// hand-edited or corrupted file is refused instead of loaded half-way.
// Zero dependencies; Node >= 20.

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { OntologyError, OntologyRegistry, canonicalJson } from './registry.mjs';

export const FILE_FORMAT = 'cumulus-id-ontology-file/1';

const digest = (state) => createHash('sha256').update(canonicalJson(state)).digest('hex');

/** Serialise a registry to the on-disk document (a string ending in a newline). */
export function serializeOntology(registry) {
  const state = registry.exportState();
  return JSON.stringify({ format: FILE_FORMAT, sha256: digest(state), state }, null, 2) + '\n';
}

/** Parse and fully validate an on-disk document. opts are passed to the registry (e.g. now). */
export function deserializeOntology(text, opts = {}) {
  let doc;
  // Editors on Windows prepend a UTF-8 BOM; it is not part of the JSON document.
  if (typeof text === 'string' && text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  try { doc = JSON.parse(text); } catch (e) { throw new OntologyError('invalid_snapshot', `ontology file is not JSON: ${e.message}`); }
  if (!doc || typeof doc !== 'object' || doc.format !== FILE_FORMAT) throw new OntologyError('invalid_snapshot', `unsupported ontology file format: ${JSON.stringify(doc?.format)}`);
  if (!doc.state || typeof doc.state !== 'object' || Array.isArray(doc.state)) throw new OntologyError('invalid_snapshot', 'ontology file has no state object');
  let actual;
  // Pathologically deep nesting overflows the canonicalizer's stack; that is a bad file, not a crash.
  try { actual = digest(doc.state); } catch (e) {
    if (e instanceof RangeError) throw new OntologyError('invalid_snapshot', 'ontology file state is nested too deeply');
    throw e;
  }
  if (typeof doc.sha256 !== 'string' || doc.sha256 !== actual) throw new OntologyError('invalid_snapshot', 'ontology file digest mismatch (corrupted or edited)');
  return OntologyRegistry.fromState(doc.state, opts);
}

function flush(path) {
  const isDir = lstatSync(path).isDirectory();
  if (isDir && process.platform === 'win32') return;
  const fd = openSync(path, isDir ? 'r' : 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/**
 * Atomically write the registry to `path` (mode 0600). The document is
 * re-read and validated from the temp file before the rename, so a write
 * that would not load again never replaces a good file.
 */
export function saveOntology(path, registry, { fsync = flush } = {}) {
  const text = serializeOntology(registry);
  const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      const buf = Buffer.from(text, 'utf8');
      let off = 0;
      while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    } finally { closeSync(fd); }
    fsync(tmp);
    if (readFileSync(tmp, 'utf8') !== text) throw new OntologyError('write_failed', `${path}: temp file did not read back`);
    deserializeOntology(text);
    renameSync(tmp, path);
    fsync(dirname(path));
  } finally {
    rmSync(tmp, { force: true });
  }
  return path;
}

/**
 * Load a registry from `path`. A missing file returns null (the caller seeds
 * a fresh registry); any other problem throws.
 */
export function loadOntology(path, opts = {}) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  return deserializeOntology(text, opts);
}
