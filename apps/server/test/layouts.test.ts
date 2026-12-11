import { LAYOUT_MAX_PAYLOAD_BYTES } from '@beacon/core';
import type { Layout, ShowChangeEvent } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { api, createToken, createUserAndLogin, disposeAll, makeServer, v1 } from './helpers.js';
import { TestSocket, closeSockets, listening, sleep } from './ws-helpers.js';

afterEach(() => {
  closeSockets();
  return disposeAll();
});

interface ErrorBody {
  error: { code: string; message: string };
}

const payload = (n = 1) => ({ panels: [{ id: 'cuelists', n }], grid: { rows: 2 } });

async function setup() {
  const server = await makeServer();
  const admin = await createUserAndLogin(server, 'admin', 'boss');
  const alice = await createUserAndLogin(server, 'operator', 'alice');
  const bob = await createUserAndLogin(server, 'operator', 'bob');
  const prog = await createUserAndLogin(server, 'programmer', 'prog');
  const call = <T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    as: { cookie?: string; token?: string },
    body?: unknown,
    query?: Record<string, string>,
  ) =>
    api<T>(server, method, v1(url), {
      ...as,
      ...(body !== undefined ? { body } : {}),
      ...(query ? { query } : {}),
    });
  return { server, admin, alice, bob, prog, call };
}

describe('layouts: create, read, update, delete', () => {
  it('saves named layouts per user and updates and deletes them', async () => {
    const { alice, call } = await setup();
    const created = await call<Layout>('POST', '/layouts', alice, {
      name: 'Service',
      payload: payload(),
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: 'Service',
      scope: 'user',
      current: false,
      payload: payload(),
      ownerId: alice.userId,
    });

    // Names are unique per user (case-insensitive).
    const dup = await call<ErrorBody>('POST', '/layouts', alice, { name: 'service', payload: {} });
    expect(dup.status).toBe(409);

    const patched = await call<Layout>('PATCH', `/layouts/${created.body.id}`, alice, {
      name: 'Sunday',
      payload: payload(2),
    });
    expect(patched.body).toMatchObject({ name: 'Sunday', payload: payload(2) });
    expect((await call<Layout>('GET', `/layouts/${created.body.id}`, alice)).body.name).toBe(
      'Sunday',
    );

    const via = await call<Layout>('POST', '/commands/layout.save', alice, {
      layoutId: created.body.id,
      payload: payload(3),
    });
    expect(via.body.payload).toEqual(payload(3));

    const del = await call<{ deleted: true }>('DELETE', `/layouts/${created.body.id}`, alice);
    expect(del.body).toEqual({ layoutId: created.body.id, deleted: true });
    expect((await call('GET', `/layouts/${created.body.id}`, alice)).status).toBe(404);
  });

  it('keeps one working ("current") layout per user, replaced in place', async () => {
    const { alice, bob, call } = await setup();
    const first = await call<Layout>('POST', '/layouts', alice, {
      current: true,
      payload: payload(1),
    });
    expect(first.body).toMatchObject({ current: true, name: 'Current' });
    const second = await call<Layout>('POST', '/layouts', alice, {
      current: true,
      payload: payload(2),
    });
    expect(second.body.id).toBe(first.body.id);
    expect(second.body.payload).toEqual(payload(2));
    const other = await call<Layout>('POST', '/layouts', bob, {
      current: true,
      payload: payload(9),
    });
    expect(other.body.id).not.toBe(first.body.id);

    const list = await call<Layout[]>('GET', '/layouts', alice);
    expect(list.body.map((l) => l.id)).toEqual([first.body.id]);
    // Cannot be combined with a name; the working layout cannot be renamed.
    expect(
      (await call('POST', '/layouts', alice, { current: true, name: 'x', payload: {} })).status,
    ).toBe(400);
    expect(
      (await call('PATCH', `/layouts/${first.body.id}`, alice, { name: 'Renamed' })).status,
    ).toBe(400);
  });

  it('validates the body and limits the payload to 512 KB', async () => {
    const { alice, call } = await setup();
    expect((await call('POST', '/layouts', alice, { name: 'x' })).status).toBe(400);
    expect((await call('POST', '/layouts', alice, { payload: {} })).status).toBe(400);
    expect((await call('PATCH', '/layouts/not-a-uuid', alice, {})).status).toBe(400);
    const big = { blob: 'x'.repeat(LAYOUT_MAX_PAYLOAD_BYTES) };
    const res = await call<ErrorBody>('POST', '/layouts', alice, { name: 'Big', payload: big });
    expect(res.status).toBe(400);
    const ok = { blob: 'x'.repeat(LAYOUT_MAX_PAYLOAD_BYTES - 100) };
    expect((await call('POST', '/layouts', alice, { name: 'Almost', payload: ok })).status).toBe(
      201,
    );
  });

  it('API tokens cannot have layouts', async () => {
    const { server, admin, call } = await setup();
    const token = await createToken(server, admin.cookie, { role: 'admin' });
    const res = await call<ErrorBody>(
      'POST',
      '/layouts',
      { token: token.secret },
      { name: 'x', payload: {} },
    );
    expect(res.status).toBe(403);
    // ...but they can read their role's published default.
    expect((await call('GET', '/layouts/default', { token: token.secret })).status).toBe(404);
  });
});

describe('layouts: scoping', () => {
  it("users cannot read, change or delete other users' layouts", async () => {
    const { alice, bob, admin, call } = await setup();
    const mine = (
      await call<Layout>('POST', '/layouts', alice, { name: 'Private', payload: payload() })
    ).body;

    expect((await call('GET', `/layouts/${mine.id}`, bob)).status).toBe(404);
    expect((await call('PATCH', `/layouts/${mine.id}`, bob, { name: 'Hacked' })).status).toBe(404);
    expect((await call('DELETE', `/layouts/${mine.id}`, bob)).status).toBe(404);
    // The command itself says the same (an id that is not yours does not exist).
    expect(
      (await call('POST', '/commands/layout.save', bob, { layoutId: mine.id, name: 'Hacked' }))
        .status,
    ).toBe(404);
    expect((await call('POST', '/commands/layout.delete', bob, { layoutId: mine.id })).status).toBe(
      404,
    );
    expect((await call<Layout[]>('GET', '/layouts', bob)).body).toEqual([]);
    expect((await call('GET', '/layouts', bob, undefined, { all: 'true' })).status).toBe(403);

    // Admins can list and read everything, but still cannot edit someone else's layout.
    const all = await call<Layout[]>('GET', '/layouts', admin, undefined, { all: 'true' });
    expect(all.body.map((l) => l.id)).toContain(mine.id);
    expect((await call('GET', `/layouts/${mine.id}`, admin)).status).toBe(200);
    expect((await call('PATCH', `/layouts/${mine.id}`, admin, { name: 'Edited' })).status).toBe(
      404,
    );
    expect((await call<Layout>('GET', `/layouts/${mine.id}`, alice)).body.name).toBe('Private');
  });

  it('lists my layouts plus my role default, and serves GET /layouts/default', async () => {
    const { alice, bob, admin, prog, call } = await setup();
    const source = (
      await call<Layout>('POST', '/layouts', admin, {
        name: 'Operator Service',
        payload: payload(7),
      })
    ).body;
    const mine = (
      await call<Layout>('POST', '/layouts', alice, { name: 'Mine', payload: payload() })
    ).body;

    expect((await call('GET', '/layouts/default', alice)).status).toBe(404);
    const published = await call<Layout>('POST', `/layouts/${source.id}/publish`, admin, {
      role: 'operator',
    });
    expect(published.status).toBe(200);
    expect(published.body).toMatchObject({
      scope: 'role',
      role: 'operator',
      ownerId: null,
      name: 'Operator Service',
      payload: payload(7),
    });
    expect(published.body.id).not.toBe(source.id); // a copy

    const aliceList = (await call<Layout[]>('GET', '/layouts', alice)).body;
    expect(aliceList.map((l) => l.id)).toEqual([mine.id, published.body.id]);
    expect((await call<Layout[]>('GET', '/layouts', bob)).body.map((l) => l.id)).toEqual([
      published.body.id,
    ]);
    // A programmer sees no operator default.
    expect((await call<Layout[]>('GET', '/layouts', prog)).body).toEqual([]);

    const def = await call<Layout>('GET', '/layouts/default', bob);
    expect(def.body.id).toBe(published.body.id);
    expect(
      (await call<Layout>('GET', '/layouts/default', bob, undefined, { role: 'operator' })).status,
    ).toBe(200);
    expect(
      (await call('GET', '/layouts/default', bob, undefined, { role: 'programmer' })).status,
    ).toBe(403);
    expect(
      (await call('GET', '/layouts/default', admin, undefined, { role: 'operator' })).status,
    ).toBe(200);
    // The default can be read by id by its role, not by other roles.
    expect((await call('GET', `/layouts/${published.body.id}`, alice)).status).toBe(200);
    expect((await call('GET', `/layouts/${published.body.id}`, prog)).status).toBe(404);
  });
});

describe('layouts: publish and unpublish', () => {
  it('needs layout.publish, replaces the default in place and can be undone by unpublish', async () => {
    const { alice, admin, call } = await setup();
    const a = (await call<Layout>('POST', '/layouts', admin, { name: 'A', payload: payload(1) }))
      .body;
    const b = (await call<Layout>('POST', '/layouts', admin, { name: 'B', payload: payload(2) }))
      .body;
    const mine = (await call<Layout>('POST', '/layouts', alice, { name: 'Mine', payload: {} }))
      .body;

    const denied = await call<ErrorBody>('POST', `/layouts/${a.id}/publish`, alice, {
      role: 'operator',
    });
    expect(denied.status).toBe(403);
    expect(
      (
        await call('POST', '/commands/layout.publish', alice, {
          layoutId: mine.id,
          role: 'operator',
        })
      ).status,
    ).toBe(403);
    expect(
      (await call('POST', '/commands/layout.unpublish', alice, { role: 'operator' })).status,
    ).toBe(403);

    const first = (
      await call<Layout>('POST', `/layouts/${a.id}/publish`, admin, { role: 'operator' })
    ).body;
    const second = (
      await call<Layout>('POST', `/layouts/${b.id}/publish`, admin, {
        role: 'operator',
        name: 'Sunday',
      })
    ).body;
    expect(second.id).toBe(first.id);
    expect(second).toMatchObject({ name: 'Sunday', payload: payload(2) });
    expect(
      (await call<Layout[]>('GET', '/layouts', admin, undefined, { all: 'true' })).body.filter(
        (l) => l.scope === 'role',
      ),
    ).toHaveLength(1);

    // An Admin cannot publish a layout they cannot see (a missing one).
    expect(
      (
        await call('POST', '/commands/layout.publish', admin, {
          layoutId: '018f0000-0000-7000-8000-000000000000',
          role: 'operator',
        })
      ).status,
    ).toBe(404);

    // Operators cannot change or delete the role default.
    expect((await call('PATCH', `/layouts/${first.id}`, alice, { name: 'x' })).status).toBe(403);
    expect((await call('DELETE', `/layouts/${first.id}`, alice)).status).toBe(403);

    const removed = await call<{ role: string; removed: boolean }>(
      'DELETE',
      '/layouts/default',
      admin,
      undefined,
      {
        role: 'operator',
      },
    );
    expect(removed.body).toEqual({ role: 'operator', removed: true });
    expect((await call('GET', '/layouts/default', alice)).status).toBe(404);
    expect(
      (
        await call<{ removed: boolean }>('DELETE', '/layouts/default', admin, undefined, {
          role: 'operator',
        })
      ).body.removed,
    ).toBe(false);
    expect(
      (await call('DELETE', '/layouts/default', alice, undefined, { role: 'operator' })).status,
    ).toBe(403);
  });
});

describe('layouts: locked layout (Operators)', () => {
  it('stops a locked user from saving or deleting their layouts, until unlocked', async () => {
    const { alice, admin, call } = await setup();
    const mine = (
      await call<Layout>('POST', '/layouts', alice, { name: 'Mine', payload: payload() })
    ).body;

    await call('PATCH', `/users/${alice.userId}`, admin, { layoutLocked: true });
    const blocked = [
      await call<ErrorBody>('POST', '/layouts', alice, { name: 'New', payload: {} }),
      await call<ErrorBody>('POST', '/layouts', alice, { current: true, payload: {} }),
      await call<ErrorBody>('PATCH', `/layouts/${mine.id}`, alice, { payload: {} }),
      await call<ErrorBody>('DELETE', `/layouts/${mine.id}`, alice),
    ];
    for (const res of blocked) {
      expect(res.status).toBe(403);
      expect(res.body.error.message).toContain('locked');
    }
    expect((await call<Layout>('GET', `/layouts/${mine.id}`, alice)).body.payload).toEqual(
      payload(),
    );

    await call('PATCH', `/users/${alice.userId}`, admin, { layoutLocked: false });
    expect((await call('POST', '/layouts', alice, { name: 'New', payload: {} })).status).toBe(201);
  });

  it('deleting a user deletes their layouts', async () => {
    const { server, alice, admin, call } = await setup();
    await call('POST', '/layouts', alice, { name: 'Mine', payload: {} });
    expect(server.services.system.layouts.listForUser(alice.userId)).toHaveLength(1);
    await call('DELETE', `/users/${alice.userId}`, admin);
    expect(server.services.system.layouts.listForUser(alice.userId)).toHaveLength(0);
  });
});

describe('layouts: change events', () => {
  it('are delivered only to the owner and to the holders of the published role', async () => {
    const { server, url } = await listening();
    const admin = await createUserAndLogin(server, 'admin', 'boss');
    const alice = await createUserAndLogin(server, 'operator', 'alice');
    const bob = await createUserAndLogin(server, 'operator', 'bob');
    const prog = await createUserAndLogin(server, 'programmer', 'prog');

    const sockets = {
      admin: await TestSocket.connect(url, admin),
      alice: await TestSocket.connect(url, alice),
      bob: await TestSocket.connect(url, bob),
      prog: await TestSocket.connect(url, prog),
    };
    for (const [name, socket] of Object.entries(sockets)) {
      await socket.request({ type: 'subscribe', id: `s-${name}`, topics: ['show.changes'] });
    }
    const layoutEvents = (name: keyof typeof sockets) =>
      sockets[name].data<ShowChangeEvent>('show.changes').filter((e) => e.entity === 'layout');

    const post = (as: { cookie: string }, body: unknown) =>
      api<Layout>(server, 'POST', v1('/layouts'), { ...as, body });
    const mine = (await post(alice, { name: 'Mine', payload: payload(1) })).body;
    await api(server, 'PATCH', v1(`/layouts/${mine.id}`), {
      ...alice,
      body: { payload: payload(2) },
    });
    const adminLayout = (await post(admin, { name: 'Service', payload: payload(3) })).body;
    await api(server, 'POST', v1(`/layouts/${adminLayout.id}/publish`), {
      ...admin,
      body: { role: 'operator' },
    });
    // A marker that everyone receives, so we know the earlier events had time to arrive.
    await api(server, 'POST', v1('/commands/show.lock'), { ...admin, body: {} });
    for (const socket of Object.values(sockets)) {
      await socket.waitFor((m) => (m.data as ShowChangeEvent | undefined)?.ids?.[0] === 'showLock');
    }
    await sleep(50);

    // Alice: her create + update, and the role default.
    expect(
      layoutEvents('alice').map((e) => `${e.op}:${e.ids[0] === mine.id ? 'mine' : 'role'}`),
    ).toEqual(['create:mine', 'update:mine', 'create:role']);
    expect(layoutEvents('alice')[0]?.patch[0]).toMatchObject({ op: 'add', path: '' });
    // Bob (same role, other user): only the role default. He never sees Alice's layout.
    expect(layoutEvents('bob').map((e) => e.op)).toEqual(['create']);
    expect(layoutEvents('bob')[0]?.ids).not.toContain(mine.id);
    // A programmer gets neither.
    expect(layoutEvents('prog')).toEqual([]);
    // The Admin sees their own layout and the role default, not Alice's private one.
    const adminIds = layoutEvents('admin').flatMap((e) => e.ids);
    expect(adminIds).not.toContain(mine.id);
    expect(adminIds).toContain(adminLayout.id);
  });
});

describe('user change events', () => {
  it('reach the Admin and the user concerned, nobody else', async () => {
    const { server, url } = await listening();
    const admin = await createUserAndLogin(server, 'admin', 'boss');
    const alice = await createUserAndLogin(server, 'operator', 'alice');
    const bob = await createUserAndLogin(server, 'operator', 'bob');
    const sockets = {
      admin: await TestSocket.connect(url, admin),
      alice: await TestSocket.connect(url, alice),
      bob: await TestSocket.connect(url, bob),
    };
    for (const [name, socket] of Object.entries(sockets)) {
      await socket.request({ type: 'subscribe', id: `s-${name}`, topics: ['show.changes'] });
    }
    await api(server, 'POST', v1('/commands/user.update'), {
      ...admin,
      body: { userId: alice.userId, layoutLocked: true },
    });
    // A marker that everyone receives, so we know the earlier events had time to arrive.
    await api(server, 'POST', v1('/commands/show.lock'), { ...admin, body: {} });
    for (const socket of Object.values(sockets)) {
      await socket.waitFor((m) => (m.data as ShowChangeEvent | undefined)?.ids?.[0] === 'showLock');
    }
    await sleep(50);

    const userEvents = (name: keyof typeof sockets) =>
      sockets[name].data<ShowChangeEvent>('show.changes').filter((e) => e.entity === 'user');
    expect(userEvents('admin').map((e) => e.ids[0])).toEqual([alice.userId]);
    expect(userEvents('alice').map((e) => e.ids[0])).toEqual([alice.userId]);
    expect(userEvents('alice')[0]?.patch[0]).toMatchObject({
      op: 'replace',
      value: { layoutLocked: true },
    });
    expect(userEvents('bob')).toEqual([]);
  });
});

describe('shared layouts and a working layout per computer', () => {
  it('shares a whole-workspace layout with every user', async () => {
    const { alice, bob, call } = await setup();
    const created = await call<Layout>('POST', '/layouts', alice, {
      shared: true,
      name: 'Booth',
      payload: payload(),
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ scope: 'shared', ownerId: null, current: false });

    // Everyone sees it, and the name is unique among shared layouts (case-insensitive).
    const listed = await call<Layout[]>('GET', '/layouts', bob);
    expect(listed.body.filter((l) => l.scope === 'shared').map((l) => l.name)).toEqual(['Booth']);
    expect((await call<Layout>('GET', `/layouts/${created.body.id}`, bob)).status).toBe(200);
    const dup = await call<ErrorBody>('POST', '/layouts', bob, {
      shared: true,
      name: 'booth',
      payload: {},
    });
    expect(dup.status).toBe(409);

    // Anyone with layout.edit can update, rename and delete it.
    const updated = await call<Layout>('PATCH', `/layouts/${created.body.id}`, bob, {
      name: 'Booth 2',
      payload: payload(2),
    });
    expect(updated.body).toMatchObject({ name: 'Booth 2', payload: payload(2) });
    const removed = await call<{ deleted: true }>('DELETE', `/layouts/${created.body.id}`, alice);
    expect(removed.body.deleted).toBe(true);
    expect(
      (await call<Layout[]>('GET', '/layouts', bob)).body.some((l) => l.scope === 'shared'),
    ).toBe(false);
  });

  it('keeps one working layout per user and computer', async () => {
    const { alice, call } = await setup();
    const save = (computerId: string | undefined, n: number) =>
      call<Layout>('POST', '/layouts', alice, {
        current: true,
        payload: payload(n),
        ...(computerId ? { computerId } : {}),
      });
    const booth = await save('booth', 1);
    const foh = await save('foh', 2);
    const none = await save(undefined, 3);
    expect(new Set([booth.body.id, foh.body.id, none.body.id]).size).toBe(3);
    expect(booth.body.computerId).toBe('booth');
    expect(none.body.computerId).toBeNull();

    // Saving again replaces that computer's layout in place.
    const again = await save('booth', 4);
    expect(again.body.id).toBe(booth.body.id);
    const mine = (await call<Layout[]>('GET', '/layouts', alice)).body.filter((l) => l.current);
    expect(mine).toHaveLength(3);

    // A computer id belongs with the working layout only.
    const bad = await call<ErrorBody>('POST', '/layouts', alice, {
      name: 'x',
      payload: {},
      computerId: 'booth',
    });
    expect(bad.status).toBe(400);
  });
});
