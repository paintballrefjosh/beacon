import { timecodeInternalLocate, timecodeInternalStart, timecodeInternalStop } from '@beacon/core';
import type { CommandRegistry } from '@beacon/core';
import type { ServerContext } from '../services.js';

/** Bind the internal timecode generator commands (`timecode.internal.*`; M8-A1). */
export function registerTimecodeHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(timecodeInternalStart, (input, ctx) =>
    ctx.services.timecode.internalStart(input),
  );
  registry.register(timecodeInternalStop, (_input, ctx) => ctx.services.timecode.internalStop());
  registry.register(timecodeInternalLocate, (input, ctx) =>
    ctx.services.timecode.internalLocate(input),
  );
}
