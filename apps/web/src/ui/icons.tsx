import type { ComponentType, ReactNode } from 'react';

export interface IconProps {
  size?: number;
}
export type IconComponent = ComponentType<IconProps>;

export function makeIcon(children: ReactNode): IconComponent {
  return function Icon({ size = 18 }: IconProps) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        {children}
      </svg>
    );
  };
}

export const CubeIcon = makeIcon(
  <>
    <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z" />
    <path d="M12 12l8-4.5M12 12v9M12 12L4 7.5" />
  </>,
);
export const ShowsIcon = makeIcon(
  <>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M3 9h18M8 4v5M16 4v5" />
  </>,
);
export const GridIcon = makeIcon(
  <>
    <rect x="3" y="3" width="7" height="7" />
    <rect x="14" y="3" width="7" height="7" />
    <rect x="3" y="14" width="7" height="7" />
    <rect x="14" y="14" width="7" height="7" />
  </>,
);
export const SlidersIcon = makeIcon(
  <>
    <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" />
    <circle cx="16" cy="6" r="2" />
    <circle cx="10" cy="12" r="2" />
    <circle cx="18" cy="18" r="2" />
  </>,
);
export const FaderIcon = makeIcon(
  <>
    <path d="M7 3v18M17 3v18" />
    <rect x="4.5" y="13" width="5" height="4" rx="1" />
    <rect x="14.5" y="6" width="5" height="4" rx="1" />
  </>,
);
export const LockIcon = makeIcon(
  <>
    <rect x="5" y="11" width="14" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 018 0v4" />
  </>,
);
export const UnlockIcon = makeIcon(
  <>
    <rect x="5" y="11" width="14" height="10" rx="2" />
    <path d="M8 11V7a4 4 0 017.5-2" />
  </>,
);
export const PlusIcon = makeIcon(<path d="M12 5v14M5 12h14" />);
export const MinusIcon = makeIcon(<path d="M5 12h14" />);
export const LayoutIcon = makeIcon(
  <>
    <rect x="3" y="3" width="18" height="18" rx="2" />
    <path d="M3 9h18M9 21V9" />
  </>,
);
export const PaletteIcon = makeIcon(
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 3v18" />
    <path d="M12 3a9 9 0 010 18z" fill="currentColor" />
  </>,
);
export const LogoutIcon = makeIcon(
  <>
    <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4" />
    <path d="M16 17l5-5-5-5M21 12H9" />
  </>,
);
export const PopoutIcon = makeIcon(
  <>
    <path d="M14 4h6v6M20 4l-9 9" />
    <path d="M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5" />
  </>,
);
export const FloatIcon = makeIcon(
  <>
    <rect x="3" y="3" width="13" height="13" rx="1" />
    <rect x="8" y="8" width="13" height="13" rx="1" fill="var(--bg-surface)" />
  </>,
);
export const CloseIcon = makeIcon(<path d="M6 6l12 12M18 6L6 18" />);
export const UserIcon = makeIcon(
  <>
    <circle cx="12" cy="8" r="4" />
    <path d="M4 21a8 8 0 0116 0" />
  </>,
);
export const BackspaceIcon = makeIcon(
  <>
    <path d="M21 5H9l-6 7 6 7h12a1 1 0 001-1V6a1 1 0 00-1-1z" />
    <path d="M17 9l-5 6M12 9l5 6" />
  </>,
);
export const RefreshIcon = makeIcon(
  <>
    <path d="M21 12a9 9 0 11-3-6.7" />
    <path d="M21 3v6h-6" />
  </>,
);

export const HomeIcon = makeIcon(
  <>
    <path d="M3 11l9-8 9 8" />
    <path d="M5 10v10h14V10" />
    <path d="M10 20v-6h4v6" />
  </>,
);
export const ServiceIcon = makeIcon(
  <>
    <rect x="3" y="4" width="18" height="16" rx="3" />
    <path d="M10 9l5 3-5 3V9z" />
  </>,
);
export const KeyboardIcon = makeIcon(
  <>
    <rect x="2" y="6" width="20" height="12" rx="2" />
    <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" />
  </>,
);

export const KeyIcon = makeIcon(
  <>
    <circle cx="8" cy="15" r="4" />
    <path d="M11 12l9-9M16 7l3 3M14 9l2 2" />
  </>,
);
export const ShieldIcon = makeIcon(
  <>
    <path d="M12 3l8 3v6c0 4.5-3.2 8-8 9-4.8-1-8-4.5-8-9V6l8-3z" />
    <path d="M9 12l2 2 4-4" />
  </>,
);
export const SettingsIcon = makeIcon(
  <>
    <path d="M4 7h10M18 7h2M4 17h2M10 17h10" />
    <circle cx="16" cy="7" r="2" />
    <circle cx="8" cy="17" r="2" />
  </>,
);
export const ListIcon = makeIcon(
  <>
    <path d="M9 6h11M9 12h11M9 18h11" />
    <path d="M4 6h.01M4 12h.01M4 18h.01" />
  </>,
);
export const InfoIcon = makeIcon(
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v6M12 7.5h.01" />
  </>,
);

/** A disk: backups. */
export const SaveIcon = makeIcon(
  <>
    <path d="M5 4h11l4 4v12H4V5z" />
    <path d="M8 4v5h7V4M8 20v-6h8v6" />
  </>,
);
export const BellIcon = makeIcon(
  <>
    <path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9z" />
    <path d="M10 20a2 2 0 0 0 4 0" />
  </>,
);
