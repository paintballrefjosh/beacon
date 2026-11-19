import { surfaceTemplateSchema } from '../template.js';
import type { SurfaceTemplate } from '../template.js';
import akaiApc40Mk2 from './akai-apc40-mk2.json' with { type: 'json' };
import akaiApcMiniMk2 from './akai-apc-mini-mk2.json' with { type: 'json' };
import behringerXTouchCompact from './behringer-x-touch-compact.json' with { type: 'json' };
import behringerXTouchMini from './behringer-x-touch-mini.json' with { type: 'json' };
import korgNanokontrol2 from './korg-nanokontrol2.json' with { type: 'json' };
import novationLaunchpadMiniMk3 from './novation-launchpad-mini-mk3.json' with { type: 'json' };
import novationLaunchpadX from './novation-launchpad-x.json' with { type: 'json' };

/**
 * The built-in hardware templates, parsed and validated at load time (a broken template file
 * fails the import, and the template tests, immediately).
 */
export const BUILT_IN_TEMPLATES: readonly SurfaceTemplate[] = [
  akaiApcMiniMk2,
  akaiApc40Mk2,
  novationLaunchpadMiniMk3,
  novationLaunchpadX,
  behringerXTouchCompact,
  behringerXTouchMini,
  korgNanokontrol2,
].map((raw) => surfaceTemplateSchema.parse(raw));

const BY_ID: ReadonlyMap<string, SurfaceTemplate> = new Map(
  BUILT_IN_TEMPLATES.map((t) => [t.id, t]),
);

export function listTemplates(): readonly SurfaceTemplate[] {
  return BUILT_IN_TEMPLATES;
}

export function getTemplate(id: string): SurfaceTemplate | undefined {
  return BY_ID.get(id);
}

/** The template whose `portMatch` appears in a MIDI port name (case-insensitive), if any. */
export function detectTemplate(portName: string): SurfaceTemplate | undefined {
  const name = portName.toLowerCase();
  return BUILT_IN_TEMPLATES.find((t) => t.portMatch.some((m) => name.includes(m.toLowerCase())));
}
