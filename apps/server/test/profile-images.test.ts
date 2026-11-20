import type { FixtureProfile } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { api, disposeAll, v1 } from './helpers.js';
import { PNG, buildGdtf } from './mvr-helpers.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

const preview = (h: Harness, gdtf: Buffer) =>
  api<{ profile: FixtureProfile; warnings: string[] }>(h.server, 'POST', v1('/library/import'), {
    cookie: h.admin.cookie,
    body: gdtf,
    headers: { 'content-type': 'application/octet-stream' },
  });

const resource = (h: Harness, profileId: string, name: string, cookie = h.operator.cookie) =>
  h.server.app.inject({
    method: 'GET',
    url: v1(`/profiles/${profileId}/resources/${encodeURIComponent(name)}`),
    headers: { cookie },
  });

const slotImage = (profile: FixtureProfile) => profile.wheels?.[0]?.slots[1]?.image;

describe('gobo / profile images', () => {
  it('keeps the wheel images of an imported GDTF, stores them with profile.add and serves them', async () => {
    const h = await harness();
    const res = await preview(h, buildGdtf());
    expect(res.status).toBe(200);
    // The preview response carries the reference, not the bytes.
    expect(slotImage(res.body.profile)).toBe('wheels/rings.png');
    expect(JSON.stringify(res.body)).not.toContain('imageFiles');
    // Not stored until the profile is added.
    expect((await resource(h, res.body.profile.id, 'wheels/rings.png')).statusCode).toBe(404);

    await h.ok('profile.add', res.body.profile);
    const got = await resource(h, res.body.profile.id, 'wheels/rings.png');
    expect(got.statusCode).toBe(200);
    expect(got.headers['content-type']).toBe('image/png');
    expect(got.headers['etag']).toBeTruthy();
    expect(got.headers['cache-control']).toBe('private, max-age=3600');
    expect(got.headers['x-content-type-options']).toBe('nosniff');
    expect(got.rawPayload.equals(PNG)).toBe(true);
    expect(
      await resource(h, res.body.profile.id, 'wheels/rings.png', '').then((r) => r.statusCode),
    ).toBe(401);
    // The profile the venue returns carries the reference.
    const stored = (await h.get<FixtureProfile>(`/profiles/${res.body.profile.id}`)).body;
    expect(slotImage(stored)).toBe('wheels/rings.png');
  });

  it('drops pictures that are not images and unsafe SVGs, and the references to them', async () => {
    const h = await harness();
    const fake = await preview(
      h,
      buildGdtf({ images: { 'wheels/rings.png': Buffer.from('nope') } }),
    );
    expect(fake.status).toBe(200);
    expect(slotImage(fake.body.profile)).toBeUndefined();
    const evil = await preview(
      h,
      buildGdtf({
        images: {
          'wheels/rings.svg': Buffer.from(
            '<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script></svg>',
          ),
        },
      }),
    );
    expect(slotImage(evil.body.profile)).toBeUndefined();
  });

  it('serves a safe SVG gobo sandboxed', async () => {
    const h = await harness();
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><circle r="2"/></svg>',
    );
    const res = await preview(h, buildGdtf({ images: { 'wheels/rings.svg': svg } }));
    expect(slotImage(res.body.profile)).toBe('wheels/rings.svg');
    await h.ok('profile.add', res.body.profile);
    const got = await resource(h, res.body.profile.id, 'wheels/rings.svg');
    expect(got.headers['content-type']).toContain('image/svg+xml');
    expect(got.headers['content-security-policy']).toContain('sandbox');
  });

  it('a preview that expired before profile.add stores no pictures (the profile still adds)', async () => {
    const h = await harness();
    const res = await preview(h, buildGdtf());
    h.clock.now += 31 * 60 * 1000;
    await h.ok('profile.add', res.body.profile);
    expect((await resource(h, res.body.profile.id, 'wheels/rings.png')).statusCode).toBe(404);
  });

  it('profile resources need an open show', async () => {
    const h = await harness({ openShow: false });
    expect((await h.get('/profiles/x/resources/a.png')).status).toBe(409);
  });
});
