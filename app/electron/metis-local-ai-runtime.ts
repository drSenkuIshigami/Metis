import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve as absolutePath } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { unzipSync } from 'fflate';
import { inspectGguf } from './metis-local-ai-gguf';
import { models, runtimes, type Download } from './metis-local-ai-catalog';
import type {
  AiBackend,
  AiModel,
  AiPrompt,
  AiServer,
} from './shared-with-frontend/metis-local-ai.model';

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

export const fetchFile = async (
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
  source: Pick<Download, 'sha256' | 'size'>,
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
  bundledDirectory?: string,
): Promise<void> => {
  const runtime = runtimes[backend];
  const model = models.find((item) => item.id === modelId);
  if (!runtime || (!model && !isImportId(modelId)))
    throw new Error('Unsupported local AI setup.');
  const dir = absolutePath(root, 'b13865-' + backend);
  const executable = join(dir, 'llama-server.exe');
  if (!(await stat(executable).catch(() => null))?.isFile()) {
    const archive = join(root, backend + '.zip');
    const bundled = bundledDirectory && join(bundledDirectory, basename(runtime.url));
    if (bundled && (await stat(bundled).catch(() => null))?.isFile()) {
      await saveVerified(
        archive,
        runtime,
        createReadStream(bundled),
        signal,
        () => undefined,
      );
    } else {
      await saveVerified(
        archive,
        runtime,
        await fetchFile(runtime.url, signal, checkAccess),
        signal,
        checkAccess,
      );
    }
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
  const file = join(root, modelId + '.gguf');
  if (!model) {
    if (imported) {
      const { size } = await stat(imported);
      await saveVerified(
        file,
        { size, sha256: modelId },
        createReadStream(imported),
        signal,
        () => undefined,
      );
    } else if ((await digest(file, signal)) !== modelId) {
      throw new Error('File verification failed. Import the model again.');
    }
    return;
  }
  if (!imported && (await stat(file).catch(() => null))?.size === model.size) {
    if ((await digest(file, signal)) === model.sha256) return;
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

export const isImportId = (id: string): boolean =>
  typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);

const digest = async (file: string, signal: AbortSignal): Promise<string> => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex');
};

export const recognizeModel = async (
  file: string,
  signal: AbortSignal,
): Promise<AiModel> => {
  const { size, architecture } = await inspectGguf(file);
  const sha256 = await digest(file, signal);
  const known = models.find((item) => item.size === size && item.sha256 === sha256);
  if (known) return known;
  const gib = 1024 ** 3;
  return {
    id: sha256,
    label: basename(file).slice(0, 120) + ' (' + architecture + ')',
    size,
    minRam: Math.max(4, Math.ceil(size / gib) + 2),
    minVram: Math.ceil(size / gib) + 1,
  };
};

export const validServer = (server: AiServer): boolean =>
  Number.isInteger(server?.port) &&
  server.port > 0 &&
  server.port <= 65535 &&
  typeof server.model === 'string' &&
  server.model.trim().length > 0 &&
  server.model.length <= 200 &&
  !/[\x00-\x1f\x7f]/.test(server.model);

export const inferServer = async (
  server: AiServer,
  input: AiPrompt,
  signal: AbortSignal,
  key?: string,
): Promise<string> => {
  if (!validServer(server)) throw new Error('Enter a local port and model name.');
  const response = await fetch(
    'http://127.0.0.1:' + server.port + '/v1/chat/completions',
    {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      headers: {
        ['Content-Type']: 'application/json',
        ...(key ? { Authorization: 'Bearer ' + key } : {}),
      },
      body: JSON.stringify({
        model: server.model,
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
    },
  );
  if (!response.ok || !response.body) throw new Error('Local AI request failed.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of Readable.fromWeb(response.body as never)) {
    size += chunk.length;
    if (size > 65536) throw new Error('Invalid local AI response.');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const text = data.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || text.length > 4096)
    throw new Error('Invalid local AI response.');
  return text;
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
    return await inferServer({ port, model: 'kairos' }, input, abort, key);
  } finally {
    controller.abort();
  }
};
