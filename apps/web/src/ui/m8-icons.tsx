import { makeIcon } from './icons.js';

// Icons of the M8 integrations (Planning Center import, timecode).

/** A chain link: a cue or cuelist that stays linked to something outside Beacon. */
export const LinkIcon = makeIcon(
  <>
    <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
    <path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1" />
  </>,
);

/** A clock face: timecode. */
export const ClockIcon = makeIcon(
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3 2" />
  </>,
);

/** A plug: an external integration. */
export const PlugIcon = makeIcon(
  <>
    <path d="M9 3v5M15 3v5" />
    <path d="M6 8h12v3a6 6 0 0 1-12 0V8z" />
    <path d="M12 17v4" />
  </>,
);

/** An arrow into a tray: import from an outside service. */
export const ImportIcon = makeIcon(
  <>
    <path d="M12 3v12M7 10l5 5 5-5" />
    <path d="M4 19h16" />
  </>,
);

/** A music note: a song item. */
export const SongIcon = makeIcon(
  <>
    <path d="M9 18V6l10-2v12" />
    <circle cx="6.5" cy="18" r="2.5" />
    <circle cx="16.5" cy="16" r="2.5" />
  </>,
);

/** A heading bar: a section header item. */
export const SectionIcon = makeIcon(
  <>
    <path d="M4 7h16" />
    <path d="M4 12h10M4 17h6" />
  </>,
);

/** A film frame: a media item. */
export const MediaIcon = makeIcon(
  <>
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="M10 9.5v5l4.5-2.5-4.5-2.5z" />
  </>,
);

/** A small square: a plain item. */
export const ItemIcon = makeIcon(<rect x="6" y="6" width="12" height="12" rx="2" />);
