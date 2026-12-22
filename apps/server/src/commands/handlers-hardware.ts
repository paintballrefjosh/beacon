import {
  BeaconError,
  artnetClearOverride,
  artnetMapNode,
  artnetSetAlias,
  artnetOverrideId,
  artnetSetOverride,
  artnetUnmapNode,
  fixtureSchema,
  inputCreate,
  inputDelete,
  inputUpdate,
  newId,
  rdmDiscover,
  rdmIdentify,
  rdmPatch,
  rdmRefresh,
  rdmSetAddress,
  rdmSetLabel,
  rdmSetPersonality,
} from '@beacon/core';
import type { CommandRegistry, Fixture, FixtureId, FixtureProfile } from '@beacon/core';
import { normalizeUid } from '@beacon/protocols';
import type { RdmDevice } from '@beacon/protocols';
import type { RdmProfileMatch } from '@beacon/fixtures';
import { findMode } from '../catalog/rig.js';
import { modeFor, venueProfileFor } from '../hardware/rdm-view.js';
import type { ServerContext } from '../services.js';
import { EntityWriter } from '../undo/doc-tables.js';
import { SYSTEM_SCOPE_ID } from '../undo/recorder.js';
import {
  assertUniqueNumbers,
  checkPatch,
  openRigSession,
  outputUniverses,
  profileMap,
} from './rig-support.js';

/** Fixtures created by `rdm.patch` carry this tag, which keeps them linked to their device. */
export const rdmTag = (uid: string): string => `rdm:${uid}`;

interface Selected {
  device: RdmDevice;
  match: RdmProfileMatch | null;
}

function select(
  uids: readonly string[],
  devices: readonly RdmDevice[],
  matches: readonly (RdmProfileMatch | null)[],
  skipped: { uid: string; reason: string }[],
): Selected[] {
  const out: Selected[] = [];
  const seen = new Set<string>();
  for (const raw of uids) {
    const uid = normalizeUid(raw);
    if (seen.has(uid)) continue;
    seen.add(uid);
    const index = devices.findIndex((d) => d.uid === uid);
    if (index < 0) {
      skipped.push({ uid, reason: 'Not on this line: run a discovery first' });
      continue;
    }
    out.push({ device: devices[index] as RdmDevice, match: matches[index] ?? null });
  }
  return out;
}

/** Bind the DMX input and RDM commands (SPEC §8.2, §8.3). */
export function registerHardwareHandlers(registry: CommandRegistry<ServerContext>): void {
  // ---- DMX input ---------------------------------------------------------------------------

  registry.register(inputCreate, (input, { services, actor }) =>
    services.inputs.create(input, actor),
  );
  registry.register(inputUpdate, (input, { services, actor }) =>
    services.inputs.update(input.inputId, input.changes, actor),
  );
  registry.register(inputDelete, async (input, { services, actor }) => {
    await services.inputs.delete(input.inputId, actor);
    return { inputId: input.inputId, deleted: true as const };
  });

  // ---- Art-Net port overrides --------------------------------------------------------------

  const overrideWriter = (ctx: ServerContext): EntityWriter =>
    new EntityWriter(ctx.recorder, 'system', SYSTEM_SCOPE_ID, ctx.services.system.db);

  registry.register(artnetSetOverride, (input, ctx) => {
    const override = ctx.services.artnetDevices.planOverride(input);
    ctx.services.system.db.transaction(() => {
      overrideWriter(ctx).put('artnet_overrides', override);
    })();
    ctx.recorder.summary = `Override ${override.deviceName} port ${override.port}: universe ${override.universe}`;
    return override;
  });

  registry.register(artnetClearOverride, (input, ctx) => {
    const id = artnetOverrideId(input);
    const existing = ctx.services.system.artnetOverrides.get(id);
    if (!existing) throw BeaconError.notFound('That port has no universe override');
    ctx.services.system.db.transaction(() => {
      overrideWriter(ctx).remove('artnet_overrides', [{ id }]);
    })();
    ctx.recorder.summary = `Clear the override of ${existing.deviceName} port ${existing.port}`;
    return { ...input, cleared: true as const };
  });

  // ---- Art-Net mapped nodes ----------------------------------------------------------------

  registry.register(artnetMapNode, (input, ctx) => {
    const node = ctx.services.artnetDevices.planMap(input.deviceId);
    ctx.services.system.db.transaction(() => {
      overrideWriter(ctx).put('artnet_mapped_nodes', node);
    })();
    ctx.recorder.summary = `Map Art-Net node ${node.deviceName}`;
    return node;
  });

  registry.register(artnetUnmapNode, (input, ctx) => {
    const existing = ctx.services.system.artnetMapped.get(input.deviceId);
    if (!existing) throw BeaconError.notFound('That Art-Net node is not mapped');
    ctx.services.system.db.transaction(() => {
      overrideWriter(ctx).remove('artnet_mapped_nodes', [{ id: input.deviceId }]);
    })();
    ctx.recorder.summary = `Unmap Art-Net node ${existing.deviceName}`;
    return { deviceId: input.deviceId, unmapped: true as const };
  });

  registry.register(artnetSetAlias, (input, ctx) => {
    const alias = input.alias?.trim() || null;
    const system = ctx.services.system;
    const existing = system.artnetAliases.get(input.deviceId);
    const device = ctx.services.artnetDevices
      .snapshot()
      .devices.find((d) => d.id === input.deviceId);
    if (!device && !existing) throw BeaconError.notFound(`No Art-Net device ${input.deviceId}`);
    const name = device?.shortName || device?.longName || device?.ip || input.deviceId;
    system.db.transaction(() => {
      if (alias) {
        const doc = { id: input.deviceId, alias };
        overrideWriter(ctx).put('artnet_aliases', doc);
      } else if (existing) overrideWriter(ctx).remove('artnet_aliases', [{ id: input.deviceId }]);
    })();
    ctx.recorder.summary = alias
      ? `Name Art-Net node ${name} "${alias}"`
      : `Remove the name of Art-Net node ${name}`;
    return { deviceId: input.deviceId, alias };
  });

  // ---- RDM ---------------------------------------------------------------------------------

  registry.register(rdmDiscover, (input, { services }) =>
    services.rdm.discover(input.lineId, input.full),
  );
  registry.register(rdmIdentify, async (input, { services }) => {
    await services.rdm.identify(input.lineId, input.uid, input.on);
    return { uid: input.uid, on: input.on };
  });
  registry.register(rdmSetAddress, (input, { services }) =>
    services.rdm.setAddress(input.lineId, input.uid, input.address),
  );
  registry.register(rdmSetPersonality, (input, { services }) =>
    services.rdm.setPersonality(input.lineId, input.uid, input.personality),
  );
  registry.register(rdmSetLabel, (input, { services }) =>
    services.rdm.setLabel(input.lineId, input.uid, input.label),
  );
  registry.register(rdmRefresh, (input, { services }) =>
    services.rdm.refresh(input.lineId, input.uid),
  );

  registry.register(rdmPatch, async (input, ctx) => {
    const { services } = ctx;
    const { line, devices, matches } = await services.rdm.rawDevices(input.lineId);
    const skipped: { uid: string; reason: string }[] = [];
    const warnings: string[] = [];
    const selected = select(input.uids, devices, matches, skipped);

    if (input.mode === 'readdress') {
      const readdressed: { uid: string; address: number; from: number }[] = [];
      const s = openRigSession(ctx);
      const fixtures = s.rig.fixtures();
      const profiles = s.rig.profiles();
      const claimed = new Set<string>();
      const pairs: { selected: Selected; fixture: Fixture }[] = [];
      const unpaired: Selected[] = [];
      for (const sel of selected) {
        const tagged = fixtures.find((f) => f.tags?.includes(rdmTag(sel.device.uid)));
        if (tagged) {
          claimed.add(tagged.id);
          pairs.push({ selected: sel, fixture: tagged });
        } else unpaired.push(sel);
      }
      // Devices without a tagged fixture: pair with untagged fixtures of the same profile on this
      // universe, in address order, when the counts agree.
      const profileOf = (sel: Selected): string | undefined =>
        sel.match ? venueProfileFor(sel.match, profiles)?.id : undefined;
      const groups = new Map<string, Selected[]>();
      for (const sel of unpaired) {
        const profileId = profileOf(sel);
        if (profileId === undefined) {
          skipped.push({ uid: sel.device.uid, reason: 'No fixture is linked to this device' });
          continue;
        }
        groups.set(profileId, [...(groups.get(profileId) ?? []), sel]);
      }
      for (const [profileId, group] of groups) {
        const pool = fixtures
          .filter(
            (f) =>
              f.profileId === profileId &&
              f.patch?.universe === line.universe &&
              !claimed.has(f.id) &&
              !f.tags?.some((t) => t.startsWith('rdm:')),
          )
          .sort((a, b) => (a.patch?.address ?? 0) - (b.patch?.address ?? 0));
        if (pool.length !== group.length) {
          for (const sel of group) {
            skipped.push({
              uid: sel.device.uid,
              reason: `${group.length} device(s) but ${pool.length} unlinked fixture(s) of this profile on universe ${line.universe}`,
            });
          }
          continue;
        }
        group.sort((a, b) => a.device.startAddress - b.device.startAddress);
        group.forEach((sel, i) => pairs.push({ selected: sel, fixture: pool[i] as Fixture }));
      }
      for (const { selected: sel, fixture } of pairs) {
        const { device } = sel;
        const target = fixture.patch;
        if (!target) {
          skipped.push({ uid: device.uid, reason: `Fixture ${fixture.number} is not patched` });
          continue;
        }
        if (target.universe !== line.universe) {
          skipped.push({
            uid: device.uid,
            reason: `Fixture ${fixture.number} is on universe ${target.universe}, this line carries ${line.universe}`,
          });
          continue;
        }
        if (target.address + Math.max(1, device.footprint) > 513) {
          skipped.push({
            uid: device.uid,
            reason: `${device.footprint} channels do not fit at address ${target.address}`,
          });
          continue;
        }
        if (target.address === device.startAddress) {
          skipped.push({ uid: device.uid, reason: `Already at address ${target.address}` });
          continue;
        }
        try {
          const from = device.startAddress;
          await services.rdm.setAddress(input.lineId, device.uid, target.address);
          readdressed.push({ uid: device.uid, address: target.address, from });
        } catch (error) {
          skipped.push({
            uid: device.uid,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return { mode: 'readdress' as const, fixtures: [], readdressed, skipped, warnings };
    }

    // ---- create ----
    const s = openRigSession(ctx);
    const existing = s.rig.fixtures();
    const profiles: FixtureProfile[] = s.rig.profiles();
    const newProfiles: FixtureProfile[] = [];
    const created: Fixture[] = [];
    let number = s.rig.maxFixtureNumber();
    for (const sel of selected) {
      const { device, match } = sel;
      if (device.startAddress < 1) {
        skipped.push({ uid: device.uid, reason: 'The device has no DMX start address' });
        continue;
      }
      const linked = existing.find(
        (f) =>
          f.tags?.includes(rdmTag(device.uid)) ||
          (f.patch?.universe === line.universe && f.patch.address === device.startAddress),
      );
      if (linked) {
        skipped.push({
          uid: device.uid,
          reason: `Already patched as fixture ${linked.number} "${linked.name}"`,
        });
        continue;
      }
      if (!match) {
        skipped.push({ uid: device.uid, reason: 'No matching fixture profile in the library' });
        continue;
      }
      let profile = venueProfileFor(match, [...profiles, ...newProfiles]);
      if (!profile) {
        const loaded = await services.library.get(match.entry.key);
        const sameId =
          s.rig.profile(loaded.profile.id) ?? newProfiles.find((p) => p.id === loaded.profile.id);
        profile = sameId ?? loaded.profile;
        if (!sameId) newProfiles.push(profile);
      }
      const mode = modeFor(match, profile);
      if (!mode) {
        const options = match.candidateModes.map((m) => m.name).join(', ');
        skipped.push({
          uid: device.uid,
          reason:
            `Cannot tell which mode of ${match.entry.manufacturer} ${match.entry.model} the device is in` +
            (options ? ` (could be: ${options})` : ''),
        });
        continue;
      }
      if (!findMode(profile, mode.id)) continue;
      number++;
      created.push(
        fixtureSchema.parse({
          id: newId<FixtureId>(),
          number,
          name: device.label ? device.label : `${profile.shortName} ${number}`,
          profileId: profile.id,
          modeId: mode.id,
          patch: { universe: line.universe, address: device.startAddress },
          tags: [rdmTag(device.uid)],
        }),
      );
    }
    if (created.length > 0) {
      assertUniqueNumbers([...existing, ...created], new Set(created.map((f) => f.id)));
      warnings.push(
        ...checkPatch({
          final: [...existing, ...created],
          profiles: profileMap([...profiles, ...newProfiles]),
          changed: new Set(created.map((f) => f.id)),
          allowOverlap: false,
          outputUniverses: outputUniverses(services),
        }),
      );
      s.db.transaction(() => {
        for (const profile of newProfiles) s.writer.put('profiles', profile, null);
        s.writer.putMany(
          'fixtures',
          created.map((after) => ({ after, before: null })),
        );
      })();
      ctx.recorder.summary = `Patched ${created.length} fixture${created.length === 1 ? '' : 's'} from RDM`;
    }
    if (created.length === 0 && skipped.length === 0) {
      throw BeaconError.validation('Nothing to patch');
    }
    return { mode: 'create' as const, fixtures: created, readdressed: [], skipped, warnings };
  });
}
