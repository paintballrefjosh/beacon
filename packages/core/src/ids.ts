import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';

declare const idBrand: unique symbol;

/**
 * A string id branded at the type level so that, e.g., a `CueId` cannot be passed where a
 * `FixtureId` is expected. At runtime every id is a plain UUIDv7 string.
 */
export type Id<B extends string = string> = string & { readonly [idBrand]: B };

export type FixtureId = Id<'Fixture'>;
export type FixtureProfileId = Id<'FixtureProfile'>;
export type FixtureModeId = Id<'FixtureMode'>;
export type GroupId = Id<'Group'>;
export type RoomObjectId = Id<'RoomObject'>;
export type PresetId = Id<'Preset'>;
export type CuelistId = Id<'Cuelist'>;
export type CueId = Id<'Cue'>;
export type EffectId = Id<'Effect'>;
export type VenueId = Id<'Venue'>;
export type ShowId = Id<'Show'>;
export type SnapshotId = Id<'Snapshot'>;
export type UserId = Id<'User'>;
export type TokenId = Id<'Token'>;
export type LayoutId = Id<'Layout'>;
export type LimitRuleId = Id<'LimitRule'>;
export type AuditId = Id<'Audit'>;

/** Generate a new UUIDv7 (time-ordered). Pass the branded type: `newId<CueId>()`. */
export function newId<I extends Id = Id>(): I {
  return uuidv7() as I;
}

/**
 * Zod schema for a branded id. Validates the string is a UUID; the brand is type-only.
 * The `name` argument is only used to drive type inference.
 */
export function idSchema<B extends string>(_name: B): z.ZodType<Id<B>, string> {
  return z.uuid() as unknown as z.ZodType<Id<B>, string>;
}

export const fixtureIdSchema = idSchema('Fixture');
export const fixtureProfileIdSchema = idSchema('FixtureProfile');
export const fixtureModeIdSchema = idSchema('FixtureMode');
export const groupIdSchema = idSchema('Group');
export const roomObjectIdSchema = idSchema('RoomObject');
export const presetIdSchema = idSchema('Preset');
export const cuelistIdSchema = idSchema('Cuelist');
export const cueIdSchema = idSchema('Cue');
export const effectIdSchema = idSchema('Effect');
export const venueIdSchema = idSchema('Venue');
export const showIdSchema = idSchema('Show');
export const snapshotIdSchema = idSchema('Snapshot');
export const userIdSchema = idSchema('User');
export const tokenIdSchema = idSchema('Token');
export const layoutIdSchema = idSchema('Layout');
export const limitRuleIdSchema = idSchema('LimitRule');
export const auditIdSchema = idSchema('Audit');
