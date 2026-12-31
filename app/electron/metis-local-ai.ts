import { app, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { execFile } from 'node:child_process';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getWin } from './main-window';
import { isMetisLocalNetworkOnly, requireMetisInternet } from './metis-network-policy';
import { models, recommend } from './metis-local-ai-catalog';
import { infer, install, recognizeModel } from './metis-local-ai-runtime';
import type {
  AiPrompt,
  AiSetup,
  AiStatus,
} from './shared-with-frontend/metis-local-ai.model';

const gib = 1024 ** 3;
const root = (): string => join(app.getPath('userData'), 'local-ai');
const settingsFile = (): string => join(root(), 'settings.json');
type Settings = Required<Pick<AiSetup, 'modelId' | 'backend'>> & { enabled: boolean };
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
      models.some((m) => m.id === saved.modelId) &&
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

const setup = async (request: AiSetup, signal: AbortSignal): Promise<boolean> => {
  if (
    !['download', 'import', 'installed'].includes(request?.source) ||
    !['cpu', 'vulkan'].includes(request.backend)
  )
    throw new Error('Invalid local AI selection.');
  const previous = await settings();
  let file: string | undefined;
  let id = request.modelId;
  if (request.source === 'import') {
    const choice = await dialog.showOpenDialog(getWin(), {
      title: 'Import a supported GGUF model',
      properties: ['openFile'],
      filters: [{ name: 'GGUF model', extensions: ['gguf'] }],
    });
    if (choice.canceled) return false;
    file = choice.filePaths[0];
    id = await recognizeModel(file);
  } else if (request.source === 'installed') {
    id = previous?.modelId;
  } else {
    requireMetisInternet();
  }
  const model = models.find((item) => item.id === id);
  if (!model) throw new Error('Select a supported model.');
  const { ram, vram } = await status();
  const gpu = request.backend === 'vulkan';
  if (
    ram < 4 ||
    (!gpu && ram < model.minRam) ||
    (gpu && vram !== null && vram < model.minVram)
  ) {
    throw new Error('Choose a smaller model or a different processor for this device.');
  }
  const consent = await dialog.showMessageBox(getWin(), {
    type: 'question',
    title: 'Enable local AI',
    buttons: ['Cancel', 'Enable local AI'],
    defaultId: 0,
    cancelId: 0,
    message: `Use ${model.label} for Kairos?`,
    detail:
      'Metis can download the verified llama.cpp runtime from GitHub and the selected model from Hugging Face. Kairos can send planning summaries and selected task titles to the model on this PC. You can disable access in Settings.',
  });
  if (consent.response !== 1) return false;
  signal.throwIfAborted();
  await install(root(), request.backend, model.id, file, signal, requireMetisInternet);
  const reply = await infer(
    root(),
    request.backend,
    model.id,
    {
      system: 'Return a JSON object.',
      prompt: 'Return {"ready":true}.',
    },
    signal,
  );
  if (JSON.parse(reply)?.ready !== true)
    throw new Error('Local model verification failed.');
  signal.throwIfAborted();
  await save({ enabled: true, modelId: model.id, backend: request.backend });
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
        /^(Select a supported|Choose a smaller|Internet access is disabled|Download unavailable|File verification failed|Local AI is busy)/.test(
          message,
        )
          ? message
          : 'Local AI setup failed. Check available memory, disk space and connectivity.',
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
      return infer(root(), saved.backend, saved.modelId, input, signal);
    });
  });
};
