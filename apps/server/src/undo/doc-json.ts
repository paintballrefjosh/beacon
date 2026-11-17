import type { JsonPatchOp, JsonValue } from '@beacon/core';

/** Helpers for entity documents: plain JSON values compared and patched structurally. */

export function isPlainObject(value: unknown): value is Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length && keys.every((k) => k in b && deepEqual(a[k], b[k]))
    );
  }
  return false;
}

/** A deep copy that is guaranteed to be plain JSON (drops `undefined`, functions, ...). */
export function toJsonDoc<T>(value: T): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

const escapePointer = (key: string): string => key.replaceAll('~', '~0').replaceAll('/', '~1');
const unescapePointer = (key: string): string => key.replaceAll('~1', '/').replaceAll('~0', '~');

/**
 * RFC 6902 operations (`add`, `remove`, `replace`) that turn `from` into `to`. Objects are
 * compared key by key, recursively; arrays and scalars are replaced whole. Used both for
 * `show.changes` event patches and for undo, which applies the inverse diff to the *current*
 * document so unrelated fields changed by someone else survive (SPEC §9.5).
 */
export function diffDocs(from: JsonValue, to: JsonValue, path = ''): JsonPatchOp[] {
  if (deepEqual(from, to)) return [];
  if (isPlainObject(from) && isPlainObject(to)) {
    const ops: JsonPatchOp[] = [];
    for (const key of Object.keys(from)) {
      if (!(key in to)) ops.push({ op: 'remove', path: `${path}/${escapePointer(key)}` });
    }
    for (const [key, value] of Object.entries(to)) {
      const child = `${path}/${escapePointer(key)}`;
      if (!(key in from)) ops.push({ op: 'add', path: child, value });
      else ops.push(...diffDocs(from[key] as JsonValue, value, child));
    }
    return ops;
  }
  return [{ op: 'replace', path, value: to }];
}

/** Apply `add` / `remove` / `replace` operations (as produced by {@link diffDocs}) to a copy. */
export function applyDocOps(doc: JsonValue, ops: readonly JsonPatchOp[]): JsonValue {
  let result: JsonValue = toJsonDoc(doc);
  for (const op of ops) {
    if (op.op !== 'add' && op.op !== 'remove' && op.op !== 'replace') {
      throw new Error(`unsupported document operation "${op.op}"`);
    }
    if (op.path === '') {
      if (op.op === 'remove') throw new Error('cannot remove the document root');
      result = toJsonDoc(op.value);
      continue;
    }
    const keys = op.path.split('/').slice(1).map(unescapePointer);
    const last = keys.pop() as string;
    let node: JsonValue = result;
    for (const key of keys) {
      if (!isPlainObject(node)) throw new Error(`path ${op.path} does not exist`);
      const next: JsonValue | undefined = node[key];
      if (next === undefined) throw new Error(`path ${op.path} does not exist`);
      node = next;
    }
    if (!isPlainObject(node)) throw new Error(`path ${op.path} does not exist`);
    if (op.op === 'remove') delete node[last];
    else node[last] = toJsonDoc(op.value);
  }
  return result;
}
