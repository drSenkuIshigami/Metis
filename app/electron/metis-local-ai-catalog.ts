import type { AiModel } from './shared-with-frontend/metis-local-ai.model';

export interface Download {
  url: string;
  size: number;
  sha256: string;
}

const model = (
  id: string,
  quantization: string,
  repo: string,
  revision: string,
  size: number,
  sha256: string,
  minRam: number,
  minVram: number,
): AiModel & Download => {
  const label = `Qwen3.5-${id}-${quantization}`;
  return {
    id,
    label,
    size,
    minRam,
    minVram,
    sha256,
    url: `https://huggingface.co/${repo}/Qwen3.5-${id}-GGUF/resolve/${revision}/${label}.gguf`,
  };
};

// Conservative setup guidance in GiB, not a guarantee of free memory.
export const models = [
  model(
    '0.8B',
    'Q4_0',
    'ggml-org',
    '1c0b5292de5ccd62235595d1557c0d70d46c3d9d',
    563036064,
    '57d1997790d1744fba5b40a7317df71ea5e2acee28c47e78f0cce39c0703f8cf',
    4,
    2,
  ),
  model(
    '2B',
    'Q4_K_M',
    'unsloth',
    'f6d5376be1edb4d416d56da11e5397a961aca8ae',
    1280835840,
    'aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223',
    6,
    3,
  ),
  model(
    '4B',
    'Q4_K_M',
    'ggml-org',
    '8d43d974efc48399cb58957ad49c8b26bf5a109c',
    3032091584,
    '217002fa8008ef4fc6d548353a3aebef055a96e6ff8e0e2c0953ef8254a89c14',
    8,
    5,
  ),
  model(
    '9B',
    'Q4_K_M',
    'unsloth',
    '3885219b6810b007914f3a7950a8d1b469d598a5',
    5680522464,
    '03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8',
    16,
    8,
  ),
];

export const recommend = (ram: number, vram: number | null): string | null =>
  [...models]
    .reverse()
    .find((m) => ram >= m.minRam || (ram >= 4 && (vram ?? 0) >= m.minVram))?.id ?? null;

const base = 'https://github.com/ggml-org/llama.cpp/releases/download/b13865/';
export const runtimes = {
  cpu: {
    url: base + 'llama-b13865-bin-win-cpu-x64.zip',
    size: 27842406,
    sha256: '0cb0d604dac80efab250e732999db5bae76eb84c82a18565495156c93eb76949',
  },
  vulkan: {
    url: base + 'llama-b13865-bin-win-vulkan-x64.zip',
    size: 31264196,
    sha256: 'de6308c8e95f087e4cd9189b1e26eb731738677f6e312f9fbd008eed10121305',
  },
};
