import { describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';

const ok = { host: 'beacon.local', port: 8080, tls: false, allowSelfSigned: false };
const secrets = { token: 'bcn_abc123' };

describe('validateConfig', () => {
  it('builds the base URL and trims the token', () => {
    const result = validateConfig(ok, { token: '  bcn_abc123 ' });
    expect(result).toEqual({
      ok: true,
      options: {
        baseUrl: 'http://beacon.local:8080',
        token: 'bcn_abc123',
        tls: false,
        allowSelfSigned: false,
        display: 'beacon.local:8080',
      },
    });
  });

  it('uses https for TLS, and only honours self-signed together with TLS', () => {
    const tls = validateConfig({ ...ok, tls: true, allowSelfSigned: true }, secrets);
    expect(tls).toMatchObject({
      ok: true,
      options: { baseUrl: 'https://beacon.local:8080', allowSelfSigned: true },
    });
    const plain = validateConfig({ ...ok, allowSelfSigned: true }, secrets);
    expect(plain).toMatchObject({ ok: true, options: { allowSelfSigned: false } });
  });

  it('accepts a pasted URL, an IPv4 address and IPv6 (bracketed or not)', () => {
    expect(validateConfig({ ...ok, host: 'http://10.0.0.5/' }, secrets)).toMatchObject({
      options: { baseUrl: 'http://10.0.0.5:8080' },
    });
    expect(validateConfig({ ...ok, host: '::1' }, secrets)).toMatchObject({
      options: { baseUrl: 'http://[::1]:8080' },
    });
    expect(validateConfig({ ...ok, host: '[fe80::1]' }, secrets)).toMatchObject({
      options: { baseUrl: 'http://[fe80::1]:8080' },
    });
  });

  it.each([
    [{ ...ok, host: '' }, secrets, 'Enter the Beacon host'],
    [{ ...ok, host: 'bad host' }, secrets, 'not a valid host'],
    [{ ...ok, host: '10.0.0.5:9000' }, secrets, 'not a valid host'],
    [{ ...ok, port: 0 }, secrets, 'Port must be between'],
    [{ ...ok, port: 70000 }, secrets, 'Port must be between'],
    [ok, { token: '' }, 'Enter an API token'],
    [ok, undefined, 'Enter an API token'],
    [ok, { token: 'secret' }, 'start with "bcn_"'],
  ])('rejects %j with a clear message', (config, tokenSecrets, message) => {
    const result = validateConfig(config, tokenSecrets);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain(message);
  });

  it('copes with an empty first-run config', () => {
    expect(validateConfig({}, {})).toMatchObject({ ok: false });
    expect(validateConfig(null, null)).toMatchObject({ ok: false });
    // The port defaults to 8080.
    expect(validateConfig({ host: 'x' }, secrets)).toMatchObject({
      options: { baseUrl: 'http://x:8080' },
    });
  });
});
