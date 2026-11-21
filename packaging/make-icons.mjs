// Generates packaging/windows/beacon.ico (lamp lit: server running) and beacon-off.ico (lamp
// dark: server stopped) from vector shapes below. The same shapes also give the web UI its
// favicon and PWA icons (apps/web/public/favicon.svg, icon-192.png, icon-512.png); the top bar's
// inline logo (apps/web/src/ui/beacon-logo.tsx) uses the same geometry with theme colors.
// No external artwork, no dependencies.
//   node packaging/make-icons.mjs
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(HERE, 'windows');
const WEB_DIR = join(HERE, '..', 'apps', 'web', 'public');
const SIZES = [16, 24, 32, 48, 256];

const hex = (h) => [
  parseInt(h.slice(1, 3), 16),
  parseInt(h.slice(3, 5), 16),
  parseInt(h.slice(5, 7), 16),
];

const PALETTE = {
  on: { bg: '#12161c', lamp: '#ffb84d', beam: '#ffb84d', tower: '#e8edf3', band: '#c0392b' },
  off: { bg: '#12161c', lamp: '#5c6673', beam: null, tower: '#8b95a3', band: '#5c6673' },
};

// Shapes in a 64x64 design space, painted back to front.
function shapes(p) {
  const list = [];
  list.push({ kind: 'rrect', x: 0, y: 0, w: 64, h: 64, r: 13, color: p.bg, alpha: 1 });
  if (p.beam) {
    list.push({
      kind: 'poly',
      pts: [
        [32, 20],
        [3, 7],
        [3, 33],
      ],
      color: p.beam,
      alpha: 0.55,
    });
    list.push({
      kind: 'poly',
      pts: [
        [32, 20],
        [61, 7],
        [61, 33],
      ],
      color: p.beam,
      alpha: 0.55,
    });
  }
  list.push({
    kind: 'poly',
    pts: [
      [26, 30],
      [38, 30],
      [43, 58],
      [21, 58],
    ],
    color: p.tower,
    alpha: 1,
  });
  list.push({
    kind: 'poly',
    pts: [
      [24.4, 38],
      [39.6, 38],
      [41, 45],
      [23, 45],
    ],
    color: p.band,
    alpha: 1,
  });
  list.push({
    kind: 'poly',
    pts: [
      [22.2, 51],
      [41.8, 51],
      [43, 58],
      [21, 58],
    ],
    color: p.band,
    alpha: 1,
  });
  list.push({
    kind: 'poly',
    pts: [
      [24, 28],
      [40, 28],
      [38, 31],
      [26, 31],
    ],
    color: p.bg,
    alpha: 1,
  });
  list.push({ kind: 'circle', cx: 32, cy: 21, r: 7.5, color: p.lamp, alpha: 1 });
  return list;
}

function inside(s, x, y) {
  switch (s.kind) {
    case 'circle':
      return (x - s.cx) ** 2 + (y - s.cy) ** 2 <= s.r * s.r;
    case 'poly': {
      let c = false;
      const pts = s.pts;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [xi, yi] = pts[i];
        const [xj, yj] = pts[j];
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
      }
      return c;
    }
    case 'rrect': {
      if (x < s.x || y < s.y || x > s.x + s.w || y > s.y + s.h) return false;
      const dx = Math.max(s.x + s.r - x, 0, x - (s.x + s.w - s.r));
      const dy = Math.max(s.y + s.r - y, 0, y - (s.y + s.h - s.r));
      return dx * dx + dy * dy <= s.r * s.r;
    }
    default:
      return false;
  }
}

/** RGBA pixels (top-down) for one size, 4x4 supersampled. */
function render(size, palette) {
  const list = shapes(palette).map((s) => ({ ...s, rgb: hex(s.color) }));
  const px = Buffer.alloc(size * size * 4);
  const ss = 4;
  const scale = 64 / size;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0; // premultiplied accumulation over samples
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const fx = (x + (sx + 0.5) / ss) * scale;
          const fy = (y + (sy + 0.5) / ss) * scale;
          let sr = 0;
          let sg = 0;
          let sb = 0;
          let sa = 0;
          for (const s of list) {
            if (!inside(s, fx, fy)) continue;
            const k = s.alpha;
            sr = s.rgb[0] * k + sr * (1 - k);
            sg = s.rgb[1] * k + sg * (1 - k);
            sb = s.rgb[2] * k + sb * (1 - k);
            sa = k + sa * (1 - k);
          }
          r += sr;
          g += sg;
          b += sb;
          a += sa;
        }
      }
      const n = ss * ss;
      const o = (y * size + x) * 4;
      const alpha = a / n;
      px[o] = alpha > 0 ? Math.round(r / n / alpha) : 0;
      px[o + 1] = alpha > 0 ? Math.round(g / n / alpha) : 0;
      px[o + 2] = alpha > 0 ? Math.round(b / n / alpha) : 0;
      px[o + 3] = Math.round(alpha * 255);
    }
  }
  return px;
}

function png(size, rgba) {
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++)
    rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Classic BMP/DIB icon image (32-bit BGRA, bottom-up, plus an all-zero AND mask). */
function dib(size, rgba) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // XOR + AND heights
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  const xor = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const s = (y * size + x) * 4;
      const d = ((size - 1 - y) * size + x) * 4;
      xor[d] = rgba[s + 2];
      xor[d + 1] = rgba[s + 1];
      xor[d + 2] = rgba[s];
      xor[d + 3] = rgba[s + 3];
    }
  }
  const maskRow = Math.ceil(size / 32) * 4;
  return Buffer.concat([header, xor, Buffer.alloc(maskRow * size)]);
}

function ico(palette) {
  const images = SIZES.map((size) => {
    const rgba = render(size, palette);
    return { size, data: size >= 256 ? png(size, rgba) : dib(size, rgba) };
  });
  const head = Buffer.alloc(6);
  head.writeUInt16LE(1, 2); // type: icon
  head.writeUInt16LE(images.length, 4);
  const dir = Buffer.alloc(16 * images.length);
  let offset = 6 + dir.length;
  images.forEach((img, i) => {
    const o = i * 16;
    dir[o] = img.size >= 256 ? 0 : img.size;
    dir[o + 1] = img.size >= 256 ? 0 : img.size;
    dir.writeUInt16LE(1, o + 4); // planes
    dir.writeUInt16LE(32, o + 6); // bpp
    dir.writeUInt32LE(img.data.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += img.data.length;
  });
  return Buffer.concat([head, dir, ...images.map((i) => i.data)]);
}

/** The shapes as an SVG document (64x64 design space). */
function svg(palette) {
  const num = (n) => String(Math.round(n * 100) / 100);
  const parts = shapes(palette).map((s) => {
    const opacity = s.alpha < 1 ? ` fill-opacity="${s.alpha}"` : '';
    if (s.kind === 'rrect') {
      return `<rect width="${s.w}" height="${s.h}" rx="${s.r}" fill="${s.color}"${opacity}/>`;
    }
    if (s.kind === 'circle') {
      return `<circle cx="${s.cx}" cy="${s.cy}" r="${s.r}" fill="${s.color}"${opacity}/>`;
    }
    const points = s.pts.map(([x, y]) => `${num(x)},${num(y)}`).join(' ');
    return `<polygon points="${points}" fill="${s.color}"${opacity}/>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${parts.join('')}</svg>\n`;
}

writeFileSync(join(OUT_DIR, 'beacon.ico'), ico(PALETTE.on));
writeFileSync(join(OUT_DIR, 'beacon-off.ico'), ico(PALETTE.off));
writeFileSync(join(WEB_DIR, 'favicon.svg'), svg(PALETTE.on));
for (const size of [192, 512]) {
  writeFileSync(join(WEB_DIR, `icon-${size}.png`), png(size, render(size, PALETTE.on)));
}
console.log(`wrote ${join(OUT_DIR, 'beacon.ico')}, beacon-off.ico and the web icons in ${WEB_DIR}`);
