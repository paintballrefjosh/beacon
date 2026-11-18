import { z } from 'zod';
import { defineCommand } from '../define.js';
import { fixtureProfileIdSchema } from '../../ids.js';
import { fixtureProfileSchema } from '../../schemas/profile.js';

// Profile commands manage the profile copies embedded in the open show's venue. They need
// `library.edit` (Programmer and Admin by default): adding or tweaking a profile does not move
// anything in the patch. `profile.update` is the one exception that can affect the patch (a
// longer mode may overflow or overlap); overflow is rejected and new overlaps are reported as
// warnings. All three operate on the venue of the currently open show.

const profileShape = fixtureProfileSchema.shape;

/** Fields of a profile that `profile.update` may change; omitted fields are left alone. */
export const profileChangesSchema = z.object({
  manufacturer: profileShape.manufacturer.optional(),
  model: profileShape.model.optional(),
  shortName: profileShape.shortName.optional(),
  revision: z.string().max(64).optional(),
  source: profileShape.source.optional(),
  /** `null` clears the field. */
  sourceRef: profileShape.sourceRef.nullable().optional(),
  rdm: profileShape.rdm.nullable().optional(),
  physical: profileShape.physical.nullable().optional(),
  emitters: profileShape.emitters.nullable().optional(),
  wheels: profileShape.wheels.nullable().optional(),
  resources: profileShape.resources.nullable().optional(),
  /** Replaces the whole mode list. A mode used by a fixture cannot be removed. */
  modes: profileShape.modes.optional(),
});
export type ProfileChanges = z.infer<typeof profileChangesSchema>;

export const profileAdd = defineCommand({
  name: 'profile.add',
  title: 'Add fixture profile',
  description:
    "Embed a fixture profile in the open show's venue. If a profile with the same id, or the " +
    'same source + sourceRef + revision, is already there, that one is returned unchanged ' +
    '(`created: false`) so importers can call this repeatedly.',
  category: 'patch',
  permission: 'library.edit',
  undoable: true,
  input: fixtureProfileSchema,
  output: z.object({ profile: fixtureProfileSchema, created: z.boolean() }),
});

export const profileUpdate = defineCommand({
  name: 'profile.update',
  idempotent: true,
  title: 'Update fixture profile',
  description:
    'Change fields of a venue profile. Modes in use by fixtures cannot be removed, and a ' +
    'footprint change that would push a fixture past address 512 is rejected (CONFLICT); new ' +
    'overlaps are returned as warnings.',
  category: 'patch',
  permission: 'library.edit',
  undoable: true,
  input: z.object({ profileId: fixtureProfileIdSchema, changes: profileChangesSchema }),
  output: z.object({ profile: fixtureProfileSchema, warnings: z.array(z.string()) }),
});

export const profileDelete = defineCommand({
  name: 'profile.delete',
  destructive: true,
  title: 'Delete fixture profile',
  description:
    'Remove a profile from the venue. Fails with CONFLICT, listing the fixtures, while any ' +
    'fixture still uses it.',
  category: 'patch',
  permission: 'library.edit',
  undoable: true,
  input: z.object({ profileId: fixtureProfileIdSchema }),
  output: z.object({ profileId: fixtureProfileIdSchema, deleted: z.literal(true) }),
});

export const profileCommands = [profileAdd, profileUpdate, profileDelete] as const;
