import type { RoomObjectType } from '@beacon/core';
import type { IconComponent } from '../../ui/icons.js';
import { makeIcon } from '../../ui/icons.js';

// Simple line icons for the room objects, drawn for Beacon: top-down where that reads
// (people, chairs, kit), plain pictograms otherwise.

export const RoomIcon = makeIcon(
  <>
    <path d="M3 10.5L12 4l9 6.5" />
    <path d="M5 9.5V20h14V9.5" />
    <path d="M10 20v-5h4v5" />
  </>,
);

export const SelectToolIcon = makeIcon(
  <>
    <path d="M5 4l13 6.5-5.5 1.8L10.3 18 5 4z" />
  </>,
);

const stage = makeIcon(
  <>
    <rect x="3" y="4.5" width="18" height="11" rx="0.8" />
    <path d="M3 15.5l-1.5 4h21l-1.5-4" />
  </>,
);
const rectangle = makeIcon(<rect x="4" y="7" width="16" height="10" rx="1" />);
const ellipse = makeIcon(<ellipse cx="12" cy="12" rx="8" ry="5.5" />);
const line = makeIcon(
  <>
    <path d="M5 18L19 6" />
    <circle cx="5" cy="18" r="1.4" />
    <circle cx="19" cy="6" r="1.4" />
  </>,
);
const polyline = makeIcon(
  <>
    <path d="M4 17l5-8 5 5 6-8" />
    <circle cx="4" cy="17" r="1.3" />
    <circle cx="9" cy="9" r="1.3" />
    <circle cx="14" cy="14" r="1.3" />
    <circle cx="20" cy="6" r="1.3" />
  </>,
);
const truss = makeIcon(
  <>
    <rect x="2.5" y="8.5" width="19" height="7" rx="0.5" />
    <path d="M2.5 15.5L6 8.5l3.5 7 3.5-7 3.5 7 3-7" />
  </>,
);
const batten = makeIcon(
  <>
    <rect x="2.5" y="10" width="19" height="4" rx="0.5" />
    <circle cx="7" cy="12" r="0.9" />
    <circle cx="12" cy="12" r="0.9" />
    <circle cx="17" cy="12" r="0.9" />
  </>,
);
const pipe = makeIcon(
  <>
    <path d="M5 12h14" strokeWidth={3.2} />
    <circle cx="4.5" cy="12" r="2.4" />
    <circle cx="19.5" cy="12" r="2.4" />
  </>,
);
const person = makeIcon(
  <>
    <circle cx="12" cy="9" r="3.2" />
    <path d="M5.5 20c0-4 2.9-6.2 6.5-6.2s6.5 2.2 6.5 6.2" />
    <path d="M10.5 3.2L12 1.8l1.5 1.4" />
  </>,
);
const chair = makeIcon(
  <>
    <rect x="6.5" y="9" width="11" height="10" rx="2" />
    <path d="M6 6.5h12" />
  </>,
);
const chairRow = makeIcon(
  <>
    <rect x="2.5" y="10" width="5" height="8" rx="1.2" />
    <rect x="9.5" y="10" width="5" height="8" rx="1.2" />
    <rect x="16.5" y="10" width="5" height="8" rx="1.2" />
    <path d="M2.5 7.5h19" />
  </>,
);
const drumKit = makeIcon(
  <>
    <circle cx="12" cy="14" r="3.4" />
    <circle cx="6.5" cy="9" r="2.4" />
    <circle cx="14.5" cy="7.5" r="2.4" />
    <circle cx="19" cy="14.5" r="2.6" />
    <circle cx="5" cy="17" r="1.8" />
    <path d="M18 5.2l3 3M21 5.2l-3 3" />
  </>,
);
const piano = makeIcon(
  <>
    <path d="M4 20V5h16v7.5c0 4-3 6.5-7.5 7.5H4z" />
    <path d="M4 9h16" />
    <path d="M8 5v4M12 5v4M16 5v4" />
  </>,
);
const keyboard = makeIcon(
  <>
    <rect x="2.5" y="7" width="19" height="10" rx="1.5" />
    <path d="M2.5 13h19" />
    <path d="M6 13v4M9.5 13v4M13 13v4M16.5 13v4" />
  </>,
);
const podium = makeIcon(
  <>
    <path d="M6 20V9l-1-3h14l-1 3v11H6z" />
    <path d="M12 6V3.5" />
    <circle cx="12" cy="3" r="1" />
  </>,
);
const screen = makeIcon(
  <>
    <rect x="3" y="5" width="18" height="11" rx="0.8" />
    <path d="M12 16v4M8 20h8" />
  </>,
);
const label = makeIcon(
  <>
    <path d="M6 6h12M12 6v13M9.5 19h5" />
  </>,
);

/** The icon of each room object type. */
export const ROOM_TYPE_ICONS: Readonly<Record<RoomObjectType, IconComponent>> = {
  stage,
  rectangle,
  ellipse,
  line,
  polyline,
  truss,
  batten,
  pipe,
  person,
  chair,
  'chair-row': chairRow,
  'drum-kit': drumKit,
  piano,
  keyboard,
  podium,
  screen,
  label,
};
