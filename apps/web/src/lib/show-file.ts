import { z } from 'zod';

const manifestSchema = z.object({
  format: z.number(),
  show: z.object({ id: z.string(), name: z.string() }),
  venue: z.object({ id: z.string(), name: z.string() }),
});
export type ShowFileInfo = z.infer<typeof manifestSchema>;

/**
 * What a `.beaconshow` file holds, read in the browser before it is uploaded: Beacon writes the
 * manifest as the first, uncompressed entry of the zip. Returns `null` for a file that does not
 * look like that (re-packed by another program, or not a show file at all).
 */
export async function readShowFile(file: Blob): Promise<ShowFileInfo | null> {
  const head = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
  if (head.length < 30) return null;
  const view = new DataView(head.buffer);
  const stored = view.getUint32(0, true) === 0x04034b50 && view.getUint16(8, true) === 0;
  if (!stored) return null;
  const size = view.getUint32(22, true);
  const nameLength = view.getUint16(26, true);
  const start = 30 + nameLength + view.getUint16(28, true);
  const text = new TextDecoder();
  if (text.decode(head.subarray(30, 30 + nameLength)) !== 'manifest.json') return null;
  if (start + size > head.length) return null;
  try {
    return manifestSchema.parse(JSON.parse(text.decode(head.subarray(start, start + size))));
  } catch {
    return null;
  }
}
