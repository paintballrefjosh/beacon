import { ImportError } from '../types.js';
import { isRecord } from '../util.js';

/** One pixel of an OFL matrix, 1-based position. */
export interface OflPixel {
  key: string;
  x: number;
  y: number;
  z: number;
}

export interface OflMatrix {
  /** Pixels ordered X fastest, then Y, then Z (the `eachPixelXYZ` order). */
  pixels: OflPixel[];
  count: [number, number, number];
  /** Pixel group key -> member pixel keys (in XYZ order). */
  groups: Map<string, string[]>;
}

type Constraint = (n: number) => boolean;

function parseConstraint(raw: string): Constraint {
  const exact = /^=(\d+)$/.exec(raw);
  if (exact?.[1]) return (n) => n === Number(exact[1]);
  const min = /^>=(\d+)$/.exec(raw);
  if (min?.[1]) return (n) => n >= Number(min[1]);
  const max = /^<=(\d+)$/.exec(raw);
  if (max?.[1]) return (n) => n <= Number(max[1]);
  const norm = raw === 'even' ? '2n' : raw === 'odd' ? '2n+1' : raw;
  const div = /^(\d+)n(?:\+(\d+))?$/.exec(norm);
  if (div?.[1]) {
    const d = Number(div[1]);
    const r = Number(div[2] ?? 0);
    return (n) => n % d === r;
  }
  throw new ImportError(`invalid pixel constraint "${raw}"`);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** Build the pixel list and groups from an OFL `matrix` object. */
export function buildMatrix(matrix: unknown): OflMatrix {
  if (!isRecord(matrix)) throw new ImportError('matrix must be an object');
  const pixels: OflPixel[] = [];
  let count: [number, number, number];

  if (Array.isArray(matrix.pixelKeys)) {
    const zs = matrix.pixelKeys as unknown[];
    let ny = 1;
    let nx = 1;
    zs.forEach((yRows, zi) => {
      if (!Array.isArray(yRows)) return;
      ny = Math.max(ny, yRows.length);
      (yRows as unknown[]).forEach((xCells, yi) => {
        if (!Array.isArray(xCells)) return;
        nx = Math.max(nx, xCells.length);
        (xCells as unknown[]).forEach((key, xi) => {
          if (typeof key === 'string') pixels.push({ key, x: xi + 1, y: yi + 1, z: zi + 1 });
        });
      });
    });
    count = [nx, ny, Math.max(1, zs.length)];
  } else if (
    Array.isArray(matrix.pixelCount) &&
    matrix.pixelCount.length === 3 &&
    matrix.pixelCount.every((n) => typeof n === 'number' && n >= 1)
  ) {
    const [nx, ny, nz] = matrix.pixelCount as [number, number, number];
    count = [nx, ny, nz];
    const axes = (nx > 1 ? 1 : 0) + (ny > 1 ? 1 : 0) + (nz > 1 ? 1 : 0);
    for (let z = 1; z <= nz; z++) {
      for (let y = 1; y <= ny; y++) {
        for (let x = 1; x <= nx; x++) {
          let key: string;
          if (axes <= 1) key = String(Math.max(x, y, z));
          else if (axes === 2) {
            const first = nx > 1 ? x : y;
            const last = ny > 1 ? y : z;
            key = `(${first}, ${last})`;
          } else key = `(${x}, ${y}, ${z})`;
          pixels.push({ key, x, y, z });
        }
      }
    }
  } else {
    throw new ImportError('matrix needs pixelKeys or pixelCount');
  }

  pixels.sort((a, b) => a.z - b.z || a.y - b.y || a.x - b.x);
  const byKey = new Map(pixels.map((p) => [p.key, p]));

  const groups = new Map<string, string[]>();
  if (isRecord(matrix.pixelGroups)) {
    for (const [groupKey, def] of Object.entries(matrix.pixelGroups)) {
      if (def === 'all') {
        groups.set(
          groupKey,
          pixels.map((p) => p.key),
        );
      } else if (Array.isArray(def)) {
        groups.set(groupKey, strings(def));
      } else if (isRecord(def)) {
        const axisConstraints = (['x', 'y', 'z'] as const).map((axis) =>
          strings(def[axis]).map(parseConstraint),
        );
        const nameRegexes = strings(def.name).map((p) => {
          try {
            return new RegExp(p);
          } catch {
            throw new ImportError(`invalid pixel group name pattern "${p}"`);
          }
        });
        groups.set(
          groupKey,
          pixels
            .filter((p) => {
              const pos = [p.x, p.y, p.z] as const;
              return (
                axisConstraints.every((cs, i) => cs.every((c) => c(pos[i] ?? 0))) &&
                nameRegexes.every((re) => re.test(p.key))
              );
            })
            .map((p) => p.key),
        );
      }
    }
  }
  // Drop group members that are not real pixels (keeps downstream lookups total).
  for (const [k, members] of groups) {
    groups.set(
      k,
      members.filter((m) => byKey.has(m)),
    );
  }
  return { pixels, count, groups };
}

/** Order pixel keys as OFL's `repeatFor` values do. */
export function orderedPixelKeys(matrix: OflMatrix, repeatFor: string): string[] {
  if (repeatFor === 'eachPixelGroup') return [...matrix.groups.keys()];
  const m = /^eachPixel([XYZ]{3})$/.exec(repeatFor);
  if (!m?.[1]) {
    return matrix.pixels
      .map((p) => p.key)
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  }
  const axes = m[1].split('') as ('X' | 'Y' | 'Z')[];
  const pos = (p: OflPixel, a: 'X' | 'Y' | 'Z') => (a === 'X' ? p.x : a === 'Y' ? p.y : p.z);
  const [first, second, third] = axes as ['X' | 'Y' | 'Z', 'X' | 'Y' | 'Z', 'X' | 'Y' | 'Z'];
  const keys = matrix.pixels
    .map((p) => p.key)
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const byKey = new Map(matrix.pixels.map((p) => [p.key, p]));
  return keys.sort((ka, kb) => {
    const a = byKey.get(ka);
    const b = byKey.get(kb);
    if (!a || !b) return 0;
    return (
      pos(a, third) - pos(b, third) ||
      pos(a, second) - pos(b, second) ||
      pos(a, first) - pos(b, first)
    );
  });
}
