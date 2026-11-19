import type { EffectKind, PositionShape, Waveform } from '../../lib/fx-model.js';
import { makeIcon } from '../../ui/icons.js';
import type { IconComponent } from '../../ui/icons.js';

/** One small picture per waveform, position shape and effect kind (24 x 24, stroke only). */

export const WAVEFORM_ICONS: Readonly<Record<Waveform, IconComponent>> = {
  sine: makeIcon(<path d="M2 12c3-9 7-9 10 0s7 9 10 0" />),
  triangle: makeIcon(<path d="M2 18L8 6l8 12 6-12" />),
  square: makeIcon(<path d="M2 18V6h7v12h6V6h7" />),
  sawUp: makeIcon(<path d="M2 18L12 6v12L22 6" />),
  sawDown: makeIcon(<path d="M2 6l10 12V6l10 12" />),
  ramp: makeIcon(<path d="M2 19c5 0 5-14 10-14v14c5 0 5-14 10-14" />),
  random: makeIcon(<path d="M2 14h4V6h4v10h4V9h4v8h4" />),
  step: makeIcon(<path d="M2 19h5v-5h5V9h5V5h5" />),
};

export const SHAPE_ICONS: Readonly<Record<PositionShape, IconComponent>> = {
  circle: makeIcon(<circle cx="12" cy="12" r="8" />),
  figure8: makeIcon(<path d="M12 12c-2-4-6-6-8-4s0 6 4 5c3 0 4-3 4-1s1 4 4 4 6-3 4-5-6 0-8 1" />),
  panWave: makeIcon(<path d="M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4" />),
  tiltWave: makeIcon(<path d="M12 3v18M8 7l4-4 4 4M8 17l4 4 4-4" />),
  square: makeIcon(<rect x="5" y="5" width="14" height="14" />),
};

export const KIND_ICONS: Readonly<Record<EffectKind, IconComponent>> = {
  waveform: WAVEFORM_ICONS.sine,
  'position-shape': makeIcon(
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
    </>,
  ),
  'color-chase': makeIcon(
    <>
      <circle cx="5" cy="12" r="2.5" />
      <circle cx="12" cy="12" r="2.5" />
      <circle cx="19" cy="12" r="2.5" />
    </>,
  ),
  spatial: makeIcon(
    <>
      <path d="M3 5v14M3 12h18M17 8l4 4-4 4" />
    </>,
  ),
};

/** A beat marker for the tempo controls. */
export const BeatIcon = makeIcon(
  <>
    <path d="M12 3v3M12 18v3M3 12h3M18 12h3" />
    <circle cx="12" cy="12" r="3" />
  </>,
);

/** Effects panel icon. */
export const EffectsIcon = makeIcon(
  <>
    <path d="M2 12c2-6 4-6 6 0s4 6 6 0 4-6 6 0" />
    <path d="M4 19h16" />
  </>,
);
