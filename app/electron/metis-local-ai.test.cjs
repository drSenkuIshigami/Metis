const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, readFile, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const { recommend } = require('./metis-local-ai-catalog');
const { install, saveVerified, recognizeModel } = require('./metis-local-ai-runtime');

test('recommendations use RAM and dedicated VRAM with a minimum system budget', () => {
  assert.equal(recommend(2, 2), null);
  assert.equal(recommend(4, null), '0.8B');
  assert.equal(recommend(6, null), '2B');
  assert.equal(recommend(8, 2), '4B');
  assert.equal(recommend(8, 8), '9B');
  assert.equal(recommend(64, null), '9B');
});

test('a download requires internet permission before any request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'metis-local-ai-'));
  try {
    await assert.rejects(install(root, 'cpu', '0.8B', undefined, new AbortController().signal,
      () => { throw new Error('Blocked'); }), /Blocked/);
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('verification and cancellation preserve the previous model and clean partial files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'metis-local-ai-'));
  const file = join(root, 'sample.gguf');
  const bytes = Buffer.from('GGUF synthetic data');
  const source = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const save = (input, signal) => saveVerified(file, source, Readable.from([input]), signal, () => {});
  try {
    await save(bytes, new AbortController().signal);
    await assert.rejects(save(Buffer.alloc(bytes.length), new AbortController().signal), /verification failed/);
    await assert.rejects(save(Buffer.alloc(bytes.length + 1), new AbortController().signal), /Unexpected file size/);
    await assert.rejects(save(bytes, AbortSignal.abort()), /abort/i);
    assert.deepEqual(await readFile(file), bytes);
    assert.deepEqual(await readdir(root), ['sample.gguf']);
    await assert.rejects(recognizeModel(file), /supported Qwen/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
