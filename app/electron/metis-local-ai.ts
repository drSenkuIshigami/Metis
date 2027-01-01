import { app, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { totalmem } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { getWin } from './main-window';
import { isMetisLocalNetworkOnly, requireMetisInternet } from './metis-network-policy';
import { models, recommend, runtimes } from './metis-local-ai-catalog';
import {
  infer,
  inferServer,
  install,
  isImportId,
  recognizeModel,
  validServer,
} from './metis-local-ai-runtime';
import type {
  AiBackend,
  AiServer,
  AiPrompt,
  AiSetup,
  AiStatus,
} from './shared-with-frontend/metis-local-ai.model';

const gib = 1024 ** 3;
const root = (): string => join(app.getPath('userData'), 'local-ai');
const settingsFile = (): string => join(root(), 'settings.json');
type Settings = {
  modelId: string;
  backend: AiBackend;
  enabled: boolean;
  label?: string;
  server?: AiServer;
};
const bundledDirectory = (): string => join(process.resourcesPath, 'kairos-runtime');
let running: AbortController | undefined;
let locked = false;

export const setLocalAiLocked = (value: boolean): void => {
  locked = value;
  if (value) running?.abort();
};

const settings = async (): Promise<Settings | null> => {
  try {
    const saved = JSON.parse(await readFile(settingsFile(), 'utf8'));
    if (
      (saved.server
        ? validServer(saved.server) && saved.server.model === saved.modelId
        : models.some((m) => m.id === saved.modelId) ||
          (isImportId(saved.modelId) && typeof saved.label === 'string')) &&
      ['cpu', 'vulkan'].includes(saved.backend) &&
      typeof saved.enabled === 'boolean'
    )
      return saved;
  } catch {
    // Missing or unreadable settings are disabled.
  }
  return null;
};

const save = async (config: Settings): Promise<void> => {
  await mkdir(root(), { recursive: true });
  const file = settingsFile();
  await writeFile(file + '.tmp', JSON.stringify(config));
  await rename(file + '.tmp', file);
};

const videoMemory = async (): Promise<number | null> => {
  try {
    const info = (await app.getGPUInfo('complete')) as {
      gpuDevice?: { dedicatedVideoMemory?: number }[];
    };
    const bytes = Math.max(
      0,
      ...(info.gpuDevice ?? []).map((device) => device.dedicatedVideoMemory ?? 0),
    );
    if (bytes >= gib) return Math.floor(bytes / gib);
  } catch {
    // Some Windows drivers do not expose dedicated memory to Chromium.
  }
  try {
    const { stdout } = await promisify(execFile)(
      join(process.env.SystemRoot, 'System32', 'nvidia-smi.exe'),
      ['--query-gpu=memory.total', '--format=csv,noheader,nounits'],
      { windowsHide: true, timeout: 3000 },
    );
    const mib = Math.max(...stdout.trim().split(/\r?\n/).map(Number));
    if (Number.isFinite(mib) && mib > 0) return Math.floor(mib / 1024);
  } catch {
    // NVIDIA's utility is optional.
  }
  return null;
};

const status = async (): Promise<AiStatus> => {
  const ram = Math.round(totalmem() / gib);
  const [saved, vram] = await Promise.all([settings(), videoMemory()]);
  return {
    ram,
    vram,
    recommended: recommend(ram, vram),
    models: models.map(({ id, label, size, minRam, minVram }) => ({
      id,
      label,
      size,
      minRam,
      minVram,
    })),
    installed: saved?.modelId ?? null,
    installedLabel: saved?.label ?? models.find((m) => m.id === saved?.modelId)?.label,
    server: saved?.server,
    offlineRuntimeAvailable: (
      await Promise.all(
        Object.values(runtimes).map(async (runtime) =>
          (
            await stat(join(bundledDirectory(), basename(runtime.url))).catch(() => null)
          )?.isFile(),
        ),
      )
    ).every(Boolean),
    backend: saved?.backend ?? 'cpu',
    enabled: !!saved?.enabled,
    downloadsAllowed: !isMetisLocalNetworkOnly(),
  };
};

const authorize = (event: IpcMainInvokeEvent): void => {
  const contents = getWin().webContents;
  if (
    event.sender !== contents ||
    event.senderFrame !== contents.mainFrame ||
    !event.senderFrame ||
    locked
  )
    throw new Error('Local AI is unavailable.');
};

const exclusive = async <T>(
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> => {
  if (running) throw new Error('Local AI is busy.');
  running = new AbortController();
  try {
    return await operation(running.signal);
  } finally {
    running = undefined;
  }
};

const runModel = (
  config: Settings,
  input: AiPrompt,
  signal: AbortSignal,
): Promise<string> =>
  config.server
    ? inferServer(config.server, input, signal)
    : infer(root(), config.backend, config.modelId, input, signal);

const verify = async (config: Settings, signal: AbortSignal): Promise<void> => {
  const reply = await runModel(
    config,
    {
      system: 'Return a JSON object.',
      prompt: 'Return {"ready":true}.',
    },
    signal,
  );
  if (JSON.parse(reply)?.ready !== true)
    throw new Error('The model did not return the required JSON response.');
};

const setup = async (request: AiSetup, signal: AbortSignal): Promise<boolean> => {
  const previous = await settings();
  const { ram, vram } = await status();
  let file: string | undefined;
  let config: Settings;
  let fallback = false;
  if (request?.source === 'server') {
    if (!validServer(request.server))
      throw new Error('Enter a local port and model name.');
    const server = { port: request.server.port, model: request.server.model.trim() };
    config = { enabled: true, modelId: server.model, backend: 'cpu', server };
  } else {
    if (
      !['download', 'import', 'installed'].includes(request?.source) ||
      !['cpu', 'vulkan', 'auto'].includes(request.backend) ||
      (request.backend === 'auto' && request.source !== 'import')
    )
      throw new Error('Invalid local AI selection.');
    let model;
    if (request.source === 'import') {
      const choice = await dialog.showOpenDialog(getWin(), {
        title: 'Import a GGUF model',
        properties: ['openFile'],
        filters: [{ name: 'GGUF model', extensions: ['gguf'] }],
      });
      if (choice.canceled) return false;
      file = choice.filePaths[0];
      model = await recognizeModel(file, signal);
    } else if (request.source === 'installed' && previous && !previous.server) {
      model = models.find((item) => item.id === previous.modelId);
      if (!model && isImportId(previous.modelId)) {
        model = await recognizeModel(join(root(), previous.modelId + '.gguf'), signal);
        if (model.id !== previous.modelId)
          throw new Error('File verification failed. Import the model again.');
        model.label = previous.label;
      }
    } else if (request.source === 'download') {
      requireMetisInternet();
      model = models.find((item) => item.id === request.modelId);
    }
    if (!model) throw new Error('Select a supported model.');
    const automatic = request.backend === 'auto';
    const backend =
      request.backend === 'auto'
        ? vram !== null && vram >= model.minVram
          ? 'vulkan'
          : 'cpu'
        : request.backend;
    if (
      ram < 4 ||
      (backend === 'cpu' && ram < model.minRam) ||
      (backend === 'vulkan' && vram !== null && vram < model.minVram)
    )
      throw new Error('Choose a smaller model or a different processor for this device.');
    fallback = automatic && backend === 'vulkan' && ram >= model.minRam;
    config = { enabled: true, modelId: model.id, label: model.label, backend };
  }

  const destination = config.server
    ? '127.0.0.1:' + config.server.port
    : config.backend === 'cpu'
      ? 'CPU'
      : 'Vulkan GPU';
  const consent = await dialog.showMessageBox(getWin(), {
    type: 'question',
    title: 'Enable local AI',
    buttons: ['Cancel', 'Enable local AI'],
    defaultId: 0,
    cancelId: 0,
    message:
      'Use ' + (config.label ?? config.modelId) + ' for Kairos on ' + destination + '?',
    detail:
      (config.server
        ? 'Only connect to a server you trust. The server controls how it stores or forwards requests. '
        : 'Metis will test the model with llama.cpp. ' +
          (fallback ? 'If GPU setup fails, Metis will try the CPU. ' : '')) +
      'Kairos can send planning summaries and selected task titles to this model. You can disable access in Settings.',
  });
  if (consent.response !== 1) return false;
  signal.throwIfAborted();
  if (!config.server) {
    await install(
      root(),
      config.backend,
      config.modelId,
      file,
      signal,
      requireMetisInternet,
      bundledDirectory(),
    );
  }
  try {
    await verify(config, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (!fallback) throw error;
    config.backend = 'cpu';
    await install(
      root(),
      'cpu',
      config.modelId,
      undefined,
      signal,
      requireMetisInternet,
      bundledDirectory(),
    );
    await verify(config, signal);
  }
  signal.throwIfAborted();
  await save(config);
  return true;
};

export const initMetisLocalAi = (): void => {
  if (process.platform !== 'win32' || process.arch !== 'x64') return;
  app.on('before-quit', () => running?.abort());
  ipcMain.handle('METIS_AI_STATUS', (event) => {
    authorize(event);
    return status();
  });
  ipcMain.handle('METIS_AI_SETUP', async (event, request: AiSetup) => {
    authorize(event);
    try {
      return await exclusive((signal) => setup(request, signal));
    } catch (error) {
      // Native errors can include user paths and signed download URLs.
      const message = error instanceof Error ? error.message : '';
      throw new Error(
        /^(Select a supported|Choose a smaller|Internet access is disabled|Download unavailable|File verification failed|Local AI is busy|Enter a local port|The model did not return)/.test(
          message,
        )
          ? message
          : request?.source === 'server'
            ? 'Could not verify the local server. Check the port, model name and JSON chat support.'
            : 'Could not start this model. Check GGUF compatibility, available memory, disk space and processor.',
      );
    }
  });
  ipcMain.handle('METIS_AI_DISABLE', async (event) => {
    authorize(event);
    running?.abort();
    const saved = await settings();
    if (saved) await save({ ...saved, enabled: false });
    await rm(settingsFile() + '.tmp', { force: true });
  });
  ipcMain.handle('METIS_KAIROS_ADVICE', async (event, input: AiPrompt) => {
    authorize(event);
    if (
      typeof input?.system !== 'string' ||
      typeof input.prompt !== 'string' ||
      Buffer.byteLength(input.system + input.prompt) > 3000
    )
      throw new Error('Invalid advisor input.');
    return exclusive(async (signal) => {
      const saved = await settings();
      if (!saved?.enabled) throw new Error('Local AI is disabled.');
      return runModel(saved, input, signal);
    });
  });
};
