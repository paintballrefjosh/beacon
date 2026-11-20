import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installRemoteMeta } from '../src/remote/remote-meta.js';
import { useWakeLock } from '../src/remote/use-wake-lock.js';

afterEach(() => {
  Reflect.deleteProperty(navigator, 'wakeLock');
  document.head.querySelectorAll('meta[name], link[rel="manifest"]').forEach((el) => el.remove());
  delete document.documentElement.dataset['remote'];
});

describe('remote page setup', () => {
  it('adds the manifest, the mobile web-app tags and a theme colour (once)', () => {
    installRemoteMeta();
    installRemoteMeta();
    expect(document.head.querySelectorAll('link[rel="manifest"]')).toHaveLength(1);
    expect(document.querySelector('link[rel="manifest"]')?.getAttribute('href')).toBe(
      '/remote.webmanifest',
    );
    expect(
      document.querySelector('meta[name="apple-mobile-web-app-capable"]')?.getAttribute('content'),
    ).toBe('yes');
    expect(document.querySelectorAll('meta[name="theme-color"]')).toHaveLength(1);
    expect(document.documentElement.dataset['remote']).toBe('true');
  });
});

describe('wake lock', () => {
  it('reports unsupported without the API', () => {
    const { result } = renderHook(() => useWakeLock(true));
    expect(result.current).toBe('unsupported');
  });

  it('holds a screen wake lock while mounted and releases it afterwards', async () => {
    const release = vi.fn(() => Promise.resolve());
    const request = vi.fn(() => Promise.resolve({ release, addEventListener: vi.fn() }));
    Object.defineProperty(navigator, 'wakeLock', { value: { request }, configurable: true });
    const { result, unmount } = renderHook(() => useWakeLock(true));
    await waitFor(() => expect(result.current).toBe('active'));
    expect(request).toHaveBeenCalledWith('screen');
    unmount();
    expect(release).toHaveBeenCalled();
  });

  it('reports a refused lock without throwing', async () => {
    const request = vi.fn(() => Promise.reject(new Error('NotAllowedError')));
    Object.defineProperty(navigator, 'wakeLock', { value: { request }, configurable: true });
    const { result } = renderHook(() => useWakeLock(true));
    await waitFor(() => expect(result.current).toBe('failed'));
  });
});
