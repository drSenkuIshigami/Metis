const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, readFile, readdir, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const { recommend } = require('./metis-local-ai-catalog');
const {
  install,
  saveVerified,
  recognizeModel,
  inferServer,
  validServer,
} = require('./metis-local-ai-runtime');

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
    await assert.rejects(
      install(root, 'cpu', '0.8B', undefined, new AbortController().signal, () => {
        throw new Error('Blocked');
      }),
      /Blocked/,
    );
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('verification and cancellation preserve the previous model and clean partial files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'metis-local-ai-'));
  const file = join(root, 'sample.gguf');
  const bytes = Buffer.from('GGUF synthetic data');
  const source = {
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  const save = (input, signal) =>
    saveVerified(file, source, Readable.from([input]), signal, () => {});
  try {
    await save(bytes, new AbortController().signal);
    await assert.rejects(
      save(Buffer.alloc(bytes.length), new AbortController().signal),
      /verification failed/,
    );
    await assert.rejects(
      save(Buffer.alloc(bytes.length + 1), new AbortController().signal),
      /Unexpected file size/,
    );
    await assert.rejects(save(bytes, AbortSignal.abort()), /abort/i);
    assert.deepEqual(await readFile(file), bytes);
    assert.deepEqual(await readdir(root), ['sample.gguf']);
    await assert.rejects(
      recognizeModel(file, new AbortController().signal),
      /supported GGUF/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('custom GGUF import uses the verified offline runtime without network access', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'metis-local-ai-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const file = join(root, 'sample.gguf');
  const u64 = (value) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(value));
    return b;
  };
  const str = (value) => Buffer.concat([u64(value.length), Buffer.from(value)]);
  const bytes = Buffer.concat([
    Buffer.from('GGUF'),
    Buffer.from([3, 0, 0, 0]),
    u64(1),
    u64(1),
    str('general.architecture'),
    Buffer.from([8, 0, 0, 0]),
    str('llama'),
  ]);
  await writeFile(file, bytes);
  const model = await recognizeModel(file, signal);
  assert.equal(model.id, createHash('sha256').update(bytes).digest('hex'));
  assert.match(model.label, /llama/);
  const runtime = require('./metis-local-ai-catalog').runtimes.cpu;
  const previous = { ...runtime };
  t.after(() => Object.assign(runtime, previous));
  const zip = require('fflate').zipSync({ 'llama-server.exe': Buffer.from('fixture') });
  const bundled = join(root, 'runtime.zip');
  await writeFile(bundled, zip);
  Object.assign(runtime, {
    url: bundled,
    size: zip.length,
    sha256: createHash('sha256').update(zip).digest('hex'),
  });
  const blocked = () => {
    throw new Error('No network allowed');
  };
  await install(root, 'cpu', model.id, file, signal, blocked, root);
  assert.deepEqual(await readFile(join(root, model.id + '.gguf')), bytes);
  assert.equal(
    await readFile(join(root, 'b13865-cpu', 'llama-server.exe'), 'utf8'),
    'fixture',
  );
  await writeFile(file, Buffer.alloc(24));
  await assert.rejects(
    install(root, 'cpu', model.id, file, signal, blocked),
    /verification failed/,
  );
  assert.deepEqual(await readFile(join(root, model.id + '.gguf')), bytes);
});

test('existing local server accepts JSON chat and redirects are blocked', async (t) => {
  const requests = [];
  const server = require('node:http').createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, data: JSON.parse(Buffer.concat(chunks)) });
    if (requests.length > 1) {
      res.writeHead(302, { Location: '/redirect' });
      res.end();
    } else {
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ready":true}' } }] }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const config = { port: server.address().port, model: 'test-model' };
  const prompt = { system: 'Return JSON', prompt: 'Ready?' };
  const signal = new AbortController().signal;
  assert.equal(validServer({ ...config, port: 65536 }), false);
  assert.equal(await inferServer(config, prompt, signal), '{"ready":true}');
  assert.equal(requests[0].url, '/v1/chat/completions');
  assert.equal(requests[0].data.model, config.model);
  await assert.rejects(inferServer(config, prompt, signal));
  assert.equal(requests.length, 2);
});
