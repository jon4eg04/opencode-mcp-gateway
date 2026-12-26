export function isPlausibleUtf8Prefix(
  bytes: Uint8Array,
  allowIncompleteAtEnd: boolean
): boolean {
  if (bytes.includes(0)) return false;
  let index = 0;
  while (index < bytes.length) {
    const length = sequenceLength(bytes[index]!);
    if (length === 0) return false;
    if (index + length > bytes.length) return allowIncompleteAtEnd;
    if (!hasValidContinuations(bytes, index, length)) return false;
    index += length;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function decodeUtf8Fragment(
  bytes: Uint8Array,
  offsetIsNonZero: boolean,
  maxBytes: number
): { text: string; startIndex: number; endIndex: number } | null {
  if (maxBytes < 1) return null;
  let start = 0;
  if (offsetIsNonZero) {
    while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
  }
  if (start >= bytes.length) {
    return offsetIsNonZero
      ? { text: "", startIndex: start, endIndex: start }
      : null;
  }
  let index = start;
  while (index < bytes.length && index - start < maxBytes) {
    const length = sequenceLength(bytes[index]!);
    if (length === 0 || index + length > bytes.length) return null;
    if (!hasValidContinuations(bytes, index, length)) return null;
    index += length;
  }
  if (index === start) return null;
  const fragment = bytes.subarray(start, index);
  if (fragment.includes(0)) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(fragment);
    return { text, startIndex: start, endIndex: index };
  } catch {
    return null;
  }
}

function sequenceLength(first: number): number {
  if (first < 0x80) return 1;
  if (first >= 0xc2 && first <= 0xdf) return 2;
  if (first >= 0xe0 && first <= 0xef) return 3;
  if (first >= 0xf0 && first <= 0xf4) return 4;
  return 0;
}

function hasValidContinuations(
  bytes: Uint8Array,
  start: number,
  length: number
): boolean {
  for (let offset = 1; offset < length; offset += 1) {
    if (((bytes[start + offset]! & 0xc0) !== 0x80)) return false;
  }
  return true;
}
