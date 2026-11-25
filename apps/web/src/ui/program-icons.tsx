import { makeIcon } from './icons.js';

export const ListIcon = makeIcon(
  <>
    <path d="M9 6h11M9 12h11M9 18h11" />
    <path d="M4 6h.5M4 12h.5M4 18h.5" />
  </>,
);

export const GroupIcon = makeIcon(
  <>
    <circle cx="7" cy="8" r="2.5" />
    <circle cx="17" cy="8" r="2.5" />
    <circle cx="12" cy="16" r="2.5" />
    <path d="M9.2 9.4l1.6 4.2M14.8 9.4l-1.6 4.2M9.5 8h5" />
  </>,
);

export const PresetIcon = makeIcon(
  <>
    <rect x="3" y="3" width="8" height="8" rx="2" />
    <rect x="13" y="3" width="8" height="8" rx="2" />
    <rect x="3" y="13" width="8" height="8" rx="2" />
    <rect x="13" y="13" width="8" height="8" rx="2" />
  </>,
);

export const PlayIcon = makeIcon(<path d="M7 4l13 8-13 8V4z" />);

export const PauseIcon = makeIcon(<path d="M7 4v16M17 4v16" strokeWidth="4" />);

export const BackIcon = makeIcon(<path d="M17 4L4 12l13 8V4zM20 4v16" />);

export const StopIcon = makeIcon(<rect x="5" y="5" width="14" height="14" rx="2" />);

export const CueEditorIcon = makeIcon(
  <>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M3 9h18M8 9v11" />
    <path d="M11 14h7M11 17h4" />
  </>,
);

export const SparkleIcon = makeIcon(
  <>
    <path d="M10 3l1.8 5.2L17 10l-5.2 1.8L10 17l-1.8-5.2L3 10l5.2-1.8L10 3z" />
    <path d="M18 14l.8 2.2L21 17l-2.2.8L18 20l-.8-2.2L15 17l2.2-.8L18 14z" />
  </>,
);
