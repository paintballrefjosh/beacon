import {
  artnetSnapshotSchema,
  cueEventSchema,
  engineEventSchema,
  fixtureStateEventSchema,
  mastersEventSchema,
  playbackEventSchema,
  programmerEventSchema,
  proPresenterEventPayloadSchema,
  appChangedEventSchema,
  appsEventSchema,
  cuelistsChangedEventSchema,
  macroRunSchema,
  rdmEventSchema,
  showChangeEventSchema,
  surfaceEventSchema,
  timecodeEventSchema,
  tempoEventSchema,
  limitNoticeSchema,
} from '@beacon/core';
import type {
  ArtnetSnapshot,
  CueEvent,
  EngineEvent,
  FixtureStateEvent,
  MastersEvent,
  PlaybackEvent,
  ProgrammerBuffer,
  ProPresenterEventPayload,
  AppChangedEvent,
  AppsEvent,
  CuelistsChangedEvent,
  MacroRun,
  RdmEvent,
  ShowChangeEvent,
  SurfaceEvent,
  TempoEvent,
  TimecodeEvent,
  LimitNotice,
} from '@beacon/core';
import { z } from 'zod';

/** Number of slots in a DMX universe. */
export const DMX_CHANNELS = 512;

/** Payload of an `output:N[-M]` event: one universe, base64-encoded. */
export const outputFrameSchema = z.object({
  universe: z.number().int().min(1),
  data: z.string(),
});
export type OutputFrameWire = z.infer<typeof outputFrameSchema>;

/** A decoded output frame. */
export interface OutputFrame {
  universe: number;
  /** The 512 slot values (slot 1 is index 0). */
  data: Uint8Array;
}

/** Decode base64 into bytes (`atob` exists in browsers and Node 16+). */
export function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function decodeOutputFrame(wire: OutputFrameWire): OutputFrame {
  return { universe: wire.universe, data: decodeBase64(wire.data) };
}

/**
 * Payload of `engine.stats`: `at` plus whatever counters the engine reports (plain scalars).
 * Typical keys: `running`, `universeCount`, `frameRateHz`, `frameTimeMs`, `jitterMs`,
 * `packetsSent`, `restarts`.
 */
export const engineStatsEventSchema = z
  .object({ at: z.string() })
  .catchall(z.union([z.number(), z.string(), z.boolean(), z.null()]));
export type EngineStatsEvent = z.infer<typeof engineStatsEventSchema>;

/** Static topics whose payloads the client validates. */
export interface TopicEventMap {
  'show.changes': ShowChangeEvent;
  'engine.events': EngineEvent;
  'engine.stats': EngineStatsEvent;
  /** Cuelist state events of the `playback` topic. */
  playback: PlaybackEvent;
  /**
   * Grand Master / blackout changes, also carried by the server's `playback` topic (as
   * `{ type: 'masters', ... }`): subscribing to `masters` subscribes to `playback` and delivers
   * only those events, `playback` handlers only the cuelist ones. The current values arrive
   * right after subscribing.
   */
  masters: MastersEvent;
  /**
   * The global tempo (`{ type: 'tempo', tempo: { bpm, beatPhase } }`), a view of the `playback`
   * topic like `masters`: at most about 10 per second while effects run, plus on every change.
   */
  tempo: TempoEvent;
  /** The subscriber's own programmer buffer. */
  programmer: ProgrammerBuffer;
  /** Per-fixture visual state: full on subscribe / program change / periodically, else deltas. */
  'state:fixtures': FixtureStateEvent;
  'cue.events': CueEvent;
  /** RDM discovery progress and device changes (`rdm.view`). */
  rdm: RdmEvent;
  /** Control surface status (`status`, `learning`), learn results (`learned`) and the activity monitor (`input`, at most 20 Hz per surface). */
  surfaces: SurfaceEvent;
  /** ProPresenter connection `status`, `slide` changes and `fired` triggers (`show.view`); the current status of every connection arrives right after subscribing. */
  propresenter: ProPresenterEventPayload;
  /** Timecode source status (`TimecodeSourceStatus`): at most 10 Hz per source while running, and at once on start / stop / locate. */
  timecode: TimecodeEvent;
  /** The Art-Net device list with port assignments and mismatch flags (`output.configure`): a full snapshot on subscribe, on every change and about every 3 s while polling. */
  artnet: ArtnetSnapshot;
  /** What limits did to the subscriber's own changes, and to those of consoles. */
  limits: LimitNotice;
  /** Connected apps: the list changed, or a cue's macros did not run (`show.view`). */
  apps: AppsEvent;
  /** Macros this app has to run (API tokens only, see `app.announce`). */
  macros: MacroRun;
  /** Which way Beacon works with this app (API tokens only): on subscribing and on a change. */
  'app.changed': AppChangedEvent;
  /** A list of cues to choose from is out of date (`show.view`). */
  'cuelists.changed': CuelistsChangedEvent;
}

export type KnownTopic = keyof TopicEventMap;
export type OutputTopic = `output:${number}` | `output:${number}-${number}`;

/** The event payload type for a topic (`unknown` for topics without a fixed schema). */
export type EventDataFor<T extends string> = T extends KnownTopic
  ? TopicEventMap[T]
  : T extends OutputTopic
    ? OutputFrameWire
    : unknown;

const TOPIC_SCHEMAS: Readonly<Record<string, z.ZodType>> = {
  'show.changes': showChangeEventSchema,
  'engine.events': engineEventSchema,
  'engine.stats': engineStatsEventSchema,
  playback: playbackEventSchema,
  masters: mastersEventSchema,
  tempo: tempoEventSchema,
  programmer: programmerEventSchema,
  'state:fixtures': fixtureStateEventSchema,
  'cue.events': cueEventSchema,
  rdm: rdmEventSchema,
  surfaces: surfaceEventSchema,
  propresenter: proPresenterEventPayloadSchema,
  timecode: timecodeEventSchema,
  artnet: artnetSnapshotSchema,
  limits: limitNoticeSchema,
  apps: appsEventSchema,
  macros: macroRunSchema,
  'app.changed': appChangedEventSchema,
  'cuelists.changed': cuelistsChangedEventSchema,
};

/** The schema that validates events of `topic`, if the topic has a fixed payload. */
export function schemaForTopic(topic: string): z.ZodType | undefined {
  if (topic.startsWith('output:')) return outputFrameSchema;
  return TOPIC_SCHEMAS[topic];
}
