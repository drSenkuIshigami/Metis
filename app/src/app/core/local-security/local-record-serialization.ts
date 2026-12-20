// IndexedDB preserves explicit undefined fields that JSON.stringify alone
// discards (for example an operation that clears a previously set value).
// Keep them and other supported structured data types round-trip safe.
const TAG = '__metis_local_type_v1';

type Encoded = null | boolean | string | number | Encoded[] | { [key: string]: Encoded };

const toBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
};

const fromBase64 = (value: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++)
    bytes[index] = binary.charCodeAt(index);
  return bytes;
};

const encode = (value: unknown): Encoded => {
  if (value === undefined) return { [TAG]: 'undefined' };
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return value;
  if (typeof value === 'number') {
    if (Number.isFinite(value) && !Object.is(value, -0)) return value;
    return { [TAG]: 'number', value: Object.is(value, -0) ? '-0' : String(value) };
  }
  if (typeof value === 'bigint') return { [TAG]: 'bigint', value: String(value) };
  if (Array.isArray(value)) return Array.from(value, encode);
  if (value instanceof Date) return { [TAG]: 'date', value: encode(value.getTime()) };
  if (value instanceof Uint8Array) return { [TAG]: 'bytes', value: toBase64(value) };
  if (value instanceof ArrayBuffer)
    return { [TAG]: 'buffer', value: toBase64(new Uint8Array(value)) };
  if (value instanceof Map)
    return {
      [TAG]: 'map',
      value: [...value].map(([key, item]) => [encode(key), encode(item)]),
    };
  if (value instanceof Set) return { [TAG]: 'set', value: [...value].map(encode) };
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
      throw new Error('Unsupported local database record type');
    const entries = Object.entries(value).map(
      ([key, item]) => [key, encode(item)] as [string, Encoded],
    );
    if (Object.hasOwn(value, TAG) || prototype === null) {
      return { [TAG]: prototype === null ? 'null-object' : 'object', value: entries };
    }
    return Object.fromEntries(entries);
  }
  throw new Error('Unsupported local database record value');
};

const decode = (value: Encoded): unknown => {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(decode);
  if (!Object.hasOwn(value, TAG))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, decode(item)]),
    );
  switch (value[TAG]) {
    case 'undefined':
      return undefined;
    case 'number':
      return Number(value['value']);
    case 'bigint':
      return BigInt(value['value'] as string);
    case 'date':
      return new Date(decode(value['value']) as number);
    case 'bytes':
      return fromBase64(value['value'] as string);
    case 'buffer':
      return fromBase64(value['value'] as string).buffer;
    case 'map':
      return new Map(
        (value['value'] as Encoded[][]).map(([key, item]) => [decode(key), decode(item)]),
      );
    case 'set':
      return new Set((value['value'] as Encoded[]).map(decode));
    case 'object':
    case 'null-object': {
      const entries = (value['value'] as [string, Encoded][]).map(([key, item]) => [
        key,
        decode(item),
      ]);
      const record = Object.fromEntries(entries);
      if (value[TAG] === 'null-object') Object.setPrototypeOf(record, null);
      return record;
    }
    default:
      throw new Error('Unsupported encrypted local record format');
  }
};

export const serializeLocalRecord = (value: unknown): string =>
  JSON.stringify(encode(value));
export const deserializeLocalRecord = (value: string): unknown =>
  decode(JSON.parse(value) as Encoded);
