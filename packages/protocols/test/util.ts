import type { EventEmitter } from 'node:events';

/** Concatenate byte arrays into one Buffer (used to spell out expected packets field by field). */
export function bytes(...parts: (number | number[])[]): Buffer {
  return Buffer.from(parts.flat());
}

/** `n` copies of `value`. */
export function repeat(value: number, n: number): number[] {
  return new Array<number>(n).fill(value);
}

/** DMX test pattern: slot i holds i & 0xff. */
export function rampSlots(): Uint8Array {
  return Uint8Array.from({ length: 512 }, (_, i) => i & 0xff);
}

/** Null-padded ASCII/UTF-8 field of exactly `length` bytes. */
export function paddedText(text: string, length: number): number[] {
  const out = [...Buffer.from(text, 'utf8')];
  return [...out, ...repeat(0, length - out.length)];
}

/** Resolve after one event-loop turn, so queued datagrams leave their (reused) Buffers. */
export function tick(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/** Wait for `count` emissions of `event`, failing after `timeoutMs` instead of hanging. */
export function collect<T>(
  emitter: EventEmitter,
  event: string,
  count: number,
  timeoutMs = 2000,
): Promise<T[]> {
  return new Promise<T[]>((resolve, reject) => {
    const items: T[] = [];
    const timer = setTimeout(() => {
      emitter.off(event, onItem);
      reject(new Error(`Timed out waiting for ${count} '${event}' events, got ${items.length}`));
    }, timeoutMs);
    const onItem = (item: T): void => {
      items.push(item);
      if (items.length < count) return;
      clearTimeout(timer);
      emitter.off(event, onItem);
      resolve(items);
    };
    emitter.on(event, onItem);
  });
}
