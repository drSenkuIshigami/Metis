export type AiBackend = 'cpu' | 'vulkan';

export interface AiModel {
  id: string;
  label: string;
  size: number;
  minRam: number;
  minVram: number;
}

export interface AiStatus {
  ram: number;
  vram: number | null;
  models: AiModel[];
  recommended: string | null;
  installed: string | null;
  backend: AiBackend;
  enabled: boolean;
  downloadsAllowed: boolean;
  installedLabel?: string;
  server?: AiServer;
  offlineRuntimeAvailable: boolean;
}

export interface AiServer {
  port: number;
  model: string;
}

export type AiSetup =
  | { source: 'download'; modelId: string; backend: AiBackend }
  | { source: 'import'; backend: AiBackend | 'auto' }
  | { source: 'installed'; backend: AiBackend }
  | { source: 'server'; server: AiServer };

export interface AiPrompt {
  system: string;
  prompt: string;
}
