import { open } from 'node:fs/promises';

// Read only the metadata prefix. The runtime validates the tensors and chat
// template during the readiness check, before the new settings are saved.
export const inspectGguf = async (
  file: string,
): Promise<{ size: number; architecture: string }> => {
  const invalid = new Error('Select a supported GGUF model with architecture metadata.');
  if (!file.toLowerCase().endsWith('.gguf')) throw invalid;
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size < 24) throw invalid;
    const buffer = Buffer.alloc(Math.min(size, 4 * 1024 * 1024));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    let cursor = 0;
    const take = (length: number): Buffer => {
      if (!Number.isSafeInteger(length) || length < 0 || cursor + length > bytesRead)
        throw invalid;
      const start = cursor;
      cursor += length;
      return buffer.subarray(start, cursor);
    };
    const u32 = (): number => take(4).readUInt32LE();
    const u64 = (): number => Number(take(8).readBigUInt64LE());
    const string = (): string => take(u64()).toString('utf8');
    if (take(4).toString() !== 'GGUF' || ![2, 3].includes(u32()) || !u64()) throw invalid;
    const entries = u64();
    if (entries > 100000) throw invalid;
    const widths = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8];
    for (let i = 0; i < entries; i++) {
      const name = string();
      const type = u32();
      if (name === 'general.architecture') {
        if (type !== 8) throw invalid;
        const architecture = string();
        if (!/^[a-z0-9_-]{1,64}$/i.test(architecture)) throw invalid;
        return { size, architecture };
      }
      const element = type === 9 ? u32() : type;
      const count = type === 9 ? u64() : 1;
      if (element === 8) {
        for (let n = 0; n < count; n++) take(u64());
      } else if (widths[element]) take(widths[element] * count);
      else throw invalid;
    }
    throw invalid;
  } finally {
    await handle.close();
  }
};
