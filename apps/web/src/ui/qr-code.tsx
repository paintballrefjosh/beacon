import { useMemo } from 'react';
import { encodeQr, qrSvgPath, qrViewSize } from '../lib/qr.js';

export interface QrCodeProps {
  text: string;
  /** Accessible name (what the code opens). */
  label: string;
  /** Rendered side length in CSS pixels. */
  size?: number;
}

const QUIET = 4;

/**
 * `text` as a QR code in SVG. Always black on white with a quiet zone, whatever the theme:
 * scanners need the contrast. Text that is too long for a code renders nothing.
 */
export function QrCode({ text, label, size = 200 }: QrCodeProps) {
  const symbol = useMemo(() => {
    try {
      const matrix = encodeQr(text);
      return { path: qrSvgPath(matrix, QUIET), view: qrViewSize(matrix, QUIET) };
    } catch {
      return null;
    }
  }, [text]);
  if (!symbol) return null;
  return (
    <svg
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${symbol.view} ${symbol.view}`}
      shapeRendering="crispEdges"
      data-testid="qr-code"
    >
      <rect width={symbol.view} height={symbol.view} fill="#ffffff" />
      <path d={symbol.path} fill="#000000" />
    </svg>
  );
}
