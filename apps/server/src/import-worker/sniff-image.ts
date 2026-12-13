import type { PlanImageMime } from '../catalog/plan.js';

const hasPrefix = (bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean =>
  prefix.every((value, i) => bytes[offset + i] === value);

/** SVG content that could run script if the file were ever opened as a document. */
const UNSAFE_SVG = /<\s*(script|foreignObject|iframe|embed|object)\b|\son[a-z]+\s*=|javascript:/i;

/**
 * The image type of `bytes` judged by content (never by the declared type or file name), or
 * `null` when it is not a PNG, JPEG, WebP or a safe-looking SVG.
 */
export function sniffPlanImage(bytes: Uint8Array): PlanImageMime | null {
  if (hasPrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (hasPrefix(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (hasPrefix(bytes, [0x52, 0x49, 0x46, 0x46]) && hasPrefix(bytes, [0x57, 0x45, 0x42, 0x50], 8)) {
    return 'image/webp';
  }
  const head = Buffer.from(bytes.subarray(0, 4096)).toString('utf8');
  if (/<svg[\s>]/i.test(head)) {
    const text = Buffer.from(bytes).toString('utf8');
    return UNSAFE_SVG.test(text) ? null : 'image/svg+xml';
  }
  return null;
}
