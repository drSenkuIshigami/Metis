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
}

export interface AiSetup {
  source: 'download' | 'import' | 'installed';
  modelId?: string;
  backend: AiBackend;
}

export interface AiPrompt {
  system: string;
  prompt: string;
}
