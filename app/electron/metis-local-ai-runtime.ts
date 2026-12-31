import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, resolve as absolutePath } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { unzipSync } from 'fflate';
import { models, runtimes, type Download } from './metis-local-ai-catalog';
import type { AiBackend, AiPrompt } from './shared-with-frontend/metis-local-ai.model';

const sources = new Set([
  'github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
  'huggingface.co',
  'cdn-lfs.huggingface.co',
  'cdn-lfs-us-1.huggingface.co',
  'cas-bridge.xethub.hf.co',
  'us.aws.cdn.hf.co',
]);

const fetchFile = async (
  url: string,
  signal: AbortSignal,
  checkAccess: () => void,
): Promise<Readable> => {
  for (let i = 0; i < 6; i++) {
    checkAccess();
    const target = new URL(url);
    if (
      target.protocol !== 'https:' ||
      !sources.has(target.hostname) ||
      target.username ||
      target.password ||
      target.port
    )
      throw new Error('Untrusted download host.');
    const response = await fetch(target, {
      redirect: 'manual',
      signal,
      credentials: 'omit',
    });
    if (response.ok && response.body) return Readable.fromWeb(response.body as never);
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (response.status < 300 || response.status >= 400 || !location) {
      throw new Error('Download unavailable. Check your internet connection.');
    }
    url = new URL(location, target).href;
  }
  throw new Error('Too many download redirects.');
};

export const saveVerified = async (
  file: string,
  source: Download,
  input: Readable,
  signal: AbortSignal,
  checkAccess: () => void,
): Promise<void> => {
  await mkdir(dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.part';
  const hash = createHash('sha256');
  let bytes = 0;
  const verify = new Transform({
    transform: (chunk: Buffer, _encoding, done) => {
      try {
        checkAccess();
        bytes += chunk.length;
        if (bytes > source.size) throw new Error('Unexpected file size.');
        hash.update(chunk);
        done(null, chunk);
      } catch (error) {
        done(error as Error);
      }
    },
  });
  try {
    await pipeline(input, verify, createWriteStream(temp, { flags: 'wx' }), { signal });
    if (bytes !== source.size || hash.digest('hex') !== source.sha256) {
      throw new Error(
        'File verification failed. Select a supported GGUF or retry the download.',
      );
    }
    signal.throwIfAborted();
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
};

export const install = async (
  root: string,
  backend: AiBackend,
  modelId: string,
  imported: string | undefined,
  signal: AbortSignal,
  checkAccess: () => void,
): Promise<void> => {
  const runtime = runtimes[backend];
  const model = models.find((item) => item.id === modelId);
  if (!model || !runtime) throw new Error('Unsupported local AI setup.');
  const dir = absolutePath(root, 'b13865-' + backend);
  const executable = join(dir, 'llama-server.exe');
  if (!(await stat(executable).catch(() => null))?.isFile()) {
    const archive = join(root, backend + '.zip');
    await saveVerified(
      archive,
      runtime,
      await fetchFile(runtime.url, signal, checkAccess),
      signal,
      checkAccess,
    );
    const stage = dir + '.' + randomUUID();
    try {
      const files = unzipSync(await readFile(archive), {
        filter: (entry) => /^(?:llama-server\.exe|[\w.-]+\.dll)$/i.test(entry.name),
      });
      if (!files['llama-server.exe']) throw new Error('Incomplete runtime.');
      await mkdir(stage);
      for (const [name, bytes] of Object.entries(files)) {
        await writeFile(join(stage, name), bytes, { flag: 'wx' });
      }
      signal.throwIfAborted();
      await rename(stage, dir);
    } finally {
      await rm(stage, { recursive: true, force: true });
      await rm(archive, { force: true });
    }
  }
  const file = join(root, model.id + '.gguf');
  if (!imported && (await stat(file).catch(() => null))?.size === model.size) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
    if (hash.digest('hex') === model.sha256) return;
  }
  const input = imported
    ? createReadStream(imported)
    : await fetchFile(model.url, signal, checkAccess);
  await saveVerified(
    file,
    model,
    input,
    signal,
    imported ? () => undefined : checkAccess,
  );
};

export const recognizeModel = async (file: string): Promise<string> => {
  const info = await stat(file);
  const model = models.find((item) => info.isFile() && item.size === info.size);
  if (!model || !file.toLowerCase().endsWith('.gguf'))
    throw new Error('Select a supported Qwen GGUF file.');
  return model.id;
};

const availablePort = async (): Promise<number> => {
  const socket = createServer();
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const addr = socket.address();
      socket.close(() => resolve(typeof addr === 'object' ? addr.port : 0));
    });
  });
};

// Keep the server private to this request, including during verification.
export const infer = async (
  root: string,
  backend: AiBackend,
  modelId: string,
  input: AiPrompt,
  signal: AbortSignal,
): Promise<string> => {
  const dir = absolutePath(root, 'b13865-' + backend);
  const port = await availablePort();
  const key = randomBytes(32).toString('hex');
  const url = `http://127.0.0.1:${port}`;
  const headers = {
    Authorization: 'Bearer ' + key,
    ['Content-Type']: 'application/json',
  };
  const controller = new AbortController();
  const abort = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(120000)]);
  abort.throwIfAborted();
  const child = spawn(
    join(dir, 'llama-server.exe'),
    [
      '-m',
      absolutePath(root, modelId + '.gguf'),
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--no-webui',
      '--alias',
      'kairos',
      '--reasoning',
      'off',
      '-c',
      '4096',
      '-np',
      '1',
      '-ngl',
      backend === 'vulkan' ? '99' : '0',
    ],
    {
      cwd: dir,
      windowsHide: true,
      stdio: 'ignore',
      signal: abort,
      env: { SystemRoot: process.env.SystemRoot, PATH: dir, LLAMA_API_KEY: key },
    },
  );
  child.once('error', () => controller.abort());
  child.once('exit', () => controller.abort());
  try {
    const options = { headers, signal: abort, redirect: 'error' as const };
    while (true) {
      abort.throwIfAborted();
      const health = await fetch(url + '/health', options).catch(() => null);
      if (health?.ok) break;
      await wait(300, undefined, { signal: abort });
    }
    const response = await fetch(url + '/v1/chat/completions', {
      ...options,
      method: 'POST',
      body: JSON.stringify({
        model: 'kairos',
        stream: false,
        temperature: 0,
        max_tokens: 256,
        response_format: { type: 'json_object' },
        chat_template_kwargs: { enable_thinking: false },
        messages: [
          { role: 'system', content: input.system },
          { role: 'user', content: input.prompt },
        ],
      }),
    });
    if (!response.ok) throw new Error('Local AI request failed.');
    const data = await response.json();
    const text = data.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || text.length > 4096)
      throw new Error('Invalid local AI response.');
    return text;
  } finally {
    controller.abort();
  }
};
