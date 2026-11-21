import { makeIcon } from './icons.js';

export const TableIcon = makeIcon(
  <>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M3 10h18M3 15h18M9 4v16" />
  </>,
);
export const BookIcon = makeIcon(
  <>
    <path d="M5 4h11a3 3 0 013 3v13H8a3 3 0 01-3-3V4z" />
    <path d="M5 17a3 3 0 013-3h11" />
  </>,
);
export const WrenchIcon = makeIcon(
  <path d="M14.7 6.3a4 4 0 005 5l-9.4 9.4a2.1 2.1 0 01-3-3l9.4-9.4a4 4 0 00-2-2z" />,
);
export const UndoIcon = makeIcon(
  <>
    <path d="M9 14L4 9l5-5" />
    <path d="M4 9h10a6 6 0 010 12h-3" />
  </>,
);
export const RedoIcon = makeIcon(
  <>
    <path d="M15 14l5-5-5-5" />
    <path d="M20 9H10a6 6 0 000 12h3" />
  </>,
);
export const TrashIcon = makeIcon(
  <>
    <path d="M4 7h16M10 11v6M14 11v6" />
    <path d="M6 7l1 13h10l1-13M9 7V4h6v3" />
  </>,
);
export const WarningIcon = makeIcon(
  <>
    <path d="M12 3l10 18H2L12 3z" />
    <path d="M12 10v5M12 18v.5" />
  </>,
);
export const EditIcon = makeIcon(
  <>
    <path d="M4 20h4L19 9a2.8 2.8 0 00-4-4L4 16v4z" />
    <path d="M13.5 6.5l4 4" />
  </>,
);
export const UploadIcon = makeIcon(
  <>
    <path d="M12 16V4M7 9l5-5 5 5" />
    <path d="M4 16v4h16v-4" />
  </>,
);
export const DownloadIcon = makeIcon(
  <>
    <path d="M12 4v12M7 11l5 5 5-5" />
    <path d="M4 16v4h16v-4" />
  </>,
);
