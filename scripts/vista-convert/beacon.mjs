// The small part of Beacon's HTTP API the converter uses.
import { setTimeout as sleep } from 'node:timers/promises';

/** Sign in with BEACON_TOKEN (an API token), or BEACON_NAME and BEACON_PIN. */
export async function connect(url, env) {
  const base = `${url.replace(/\/+$/, '')}/api/v1`;
  const headers = {};

  async function request(method, path, { body, type } = {}) {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { ...headers, ...(type ? { 'content-type': type } : {}) },
        body,
      });
      // The server limits how fast commands may arrive.
      if (response.status === 429 && attempt < 5 && path.startsWith('/commands/')) {
        await sleep(1000);
        continue;
      }
      if (!response.ok) {
        throw new Error(`${method} ${path} failed (${response.status}): ${await response.text()}`);
      }
      return response;
    }
  }
  const json = async (...args) => (await request(...args)).json();

  if (env.BEACON_TOKEN) {
    headers.authorization = `Bearer ${env.BEACON_TOKEN}`;
  } else if (env.BEACON_NAME && env.BEACON_PIN) {
    const response = await request('POST', '/auth/login', {
      body: JSON.stringify({ name: env.BEACON_NAME, pin: env.BEACON_PIN }),
      type: 'application/json',
    });
    headers.cookie = response.headers.getSetCookie()[0].split(';')[0];
  } else {
    throw new Error('set BEACON_TOKEN, or BEACON_NAME and BEACON_PIN');
  }

  return {
    get: (path) => json('GET', path),
    command: (name, input) =>
      json('POST', `/commands/${name}`, {
        body: JSON.stringify(input),
        type: 'application/json',
      }),
    importFile: async (filename, bytes) =>
      (
        await json('POST', `/library/import?filename=${encodeURIComponent(filename)}`, {
          body: bytes,
          type: 'application/octet-stream',
        })
      ).profile,
  };
}
