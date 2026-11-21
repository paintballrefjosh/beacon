import { fixtureVisualState } from '@beacon/core';
import type { FixtureVisual } from '@beacon/core';
import type { EngineFacade } from '../engine/facade.js';
import type { ProgramService } from './program-service.js';

/** One computed frame of fixture visuals, shared by every subscriber of a tick. */
export interface FixtureFrame {
  programVersion: number;
  /** One per fixture, in program order. Values are rounded to 3 decimals. */
  visuals: FixtureVisual[];
  /** A comparable string per fixture: equal keys mean an unchanged fixture. */
  keys: string[];
}

const round3 = (v: number): number => Math.round(v * 1000) / 1000;

/**
 * Computes `state:fixtures` frames from the engine's live slot values (SPEC §5.5, §9.4) with
 * the shared `fixtureVisualState` from `@beacon/core`. It reads the slot buffer only when
 * asked (the hub asks at most ~30 times a second, and only while someone is subscribed), and
 * returns null while the engine's slot buffer does not belong to the compiled program yet (a
 * new program was just loaded).
 */
export class FixtureStateSource {
  constructor(
    private readonly engine: EngineFacade,
    private readonly program: ProgramService,
  ) {}

  frame(): FixtureFrame | null {
    const compiled = this.program.current();
    const snapshot = this.engine.getSlotValues();
    if (!compiled || !snapshot || snapshot.programVersion !== compiled.version) return null;
    if (snapshot.values.length !== compiled.program.slots.length) return null;
    const visuals = fixtureVisualState(snapshot.values, compiled.visual);
    const keys: string[] = new Array<string>(visuals.length);
    for (let i = 0; i < visuals.length; i++) {
      const v = visuals[i] as FixtureVisual;
      v.intensity = round3(v.intensity);
      v.color.r = round3(v.color.r);
      v.color.g = round3(v.color.g);
      v.color.b = round3(v.color.b);
      if (v.pan !== undefined) v.pan = round3(v.pan);
      if (v.tilt !== undefined) v.tilt = round3(v.tilt);
      if (v.zoom !== undefined) v.zoom = round3(v.zoom);
      if (v.iris !== undefined) v.iris = round3(v.iris);
      const g = v.gobo;
      keys[i] =
        `${v.intensity}|${v.color.r}|${v.color.g}|${v.color.b}|${v.pan ?? ''}|${v.tilt ?? ''}` +
        `|${v.zoom ?? ''}|${v.strobeHz ?? ''}|${v.shutterClosed ? 1 : ''}|${v.prism ? 1 : ''}|${v.iris ?? ''}` +
        (g ? `|${g.wheelId}:${g.slotIndex}:${g.rotationDeg ?? ''}:${g.spinHz ?? ''}` : '');
    }
    return { programVersion: compiled.version, visuals, keys };
  }
}
