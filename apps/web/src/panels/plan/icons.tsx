import type { ReactNode } from 'react';
import type { IconComponent, IconProps } from '../../ui/icons.js';

function makeIcon(children: ReactNode): IconComponent {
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

export const PlanIcon = makeIcon(
  <>
    <rect x="3" y="4" width="18" height="16" rx="1" />
    <circle cx="8" cy="10" r="1.6" />
    <circle cx="15" cy="9" r="1.6" />
    <circle cx="12" cy="15" r="1.6" />
  </>,
);
/** A dashed fixture slot: fixtures waiting to be placed. */
export const UnplacedIcon = makeIcon(
  <>
    <rect x="4" y="4" width="16" height="16" rx="2" strokeDasharray="3 3" />
    <path d="M12 9v6M9 12h6" />
  </>,
);
export const InspectorIcon = makeIcon(
  <>
    <rect x="4" y="3" width="16" height="18" rx="2" />
    <path d="M8 8h8M8 12h8M8 16h5" />
  </>,
);
export const FitIcon = makeIcon(
  <>
    <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
  </>,
);
export const ZoomInIcon = makeIcon(
  <>
    <circle cx="11" cy="11" r="6" />
    <path d="M20 20l-4.5-4.5M11 8v6M8 11h6" />
  </>,
);
export const ZoomOutIcon = makeIcon(
  <>
    <circle cx="11" cy="11" r="6" />
    <path d="M20 20l-4.5-4.5M8 11h6" />
  </>,
);
export const GearIcon = makeIcon(
  <>
    <circle cx="12" cy="12" r="3" />
    <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" />
  </>,
);
export const HandIcon = makeIcon(
  <path d="M8 12V6a1.5 1.5 0 013 0v5M11 11V4.5a1.5 1.5 0 013 0V11M14 11V6a1.5 1.5 0 013 0v7c0 4-2 7-6 7-3 0-4-1.5-6-4l-1.5-2.5a1.5 1.5 0 012.5-1.5L8 14" />,
);
export const BoxSelectIcon = makeIcon(
  <>
    <rect x="4" y="4" width="16" height="16" strokeDasharray="3 3" />
    <circle cx="12" cy="12" r="2" />
  </>,
);
export const AlignLeftIcon = makeIcon(
  <>
    <path d="M4 3v18" />
    <rect x="7" y="6" width="12" height="4" />
    <rect x="7" y="14" width="7" height="4" />
  </>,
);
export const AlignRightIcon = makeIcon(
  <>
    <path d="M20 3v18" />
    <rect x="5" y="6" width="12" height="4" />
    <rect x="10" y="14" width="7" height="4" />
  </>,
);
export const AlignTopIcon = makeIcon(
  <>
    <path d="M3 4h18" />
    <rect x="6" y="7" width="4" height="12" />
    <rect x="14" y="7" width="4" height="7" />
  </>,
);
export const AlignBottomIcon = makeIcon(
  <>
    <path d="M3 20h18" />
    <rect x="6" y="5" width="4" height="12" />
    <rect x="14" y="10" width="4" height="7" />
  </>,
);
export const AlignCenterXIcon = makeIcon(
  <>
    <path d="M12 3v18" />
    <rect x="5" y="6" width="14" height="4" />
    <rect x="8" y="14" width="8" height="4" />
  </>,
);
export const AlignCenterYIcon = makeIcon(
  <>
    <path d="M3 12h18" />
    <rect x="6" y="5" width="4" height="14" />
    <rect x="14" y="8" width="4" height="8" />
  </>,
);
export const DistributeXIcon = makeIcon(
  <>
    <path d="M4 4v16M20 4v16" />
    <rect x="9.5" y="8" width="5" height="8" />
  </>,
);
export const DistributeYIcon = makeIcon(
  <>
    <path d="M4 4h16M4 20h16" />
    <rect x="8" y="9.5" width="8" height="5" />
  </>,
);
export const ArrangeIcon = makeIcon(
  <>
    <circle cx="5" cy="17" r="1.8" />
    <circle cx="9" cy="9" r="1.8" />
    <circle cx="15" cy="9" r="1.8" />
    <circle cx="19" cy="17" r="1.8" />
  </>,
);
export const LiveIcon = makeIcon(
  <>
    <circle cx="12" cy="12" r="3" />
    <path d="M6.3 6.3a8 8 0 000 11.4M17.7 6.3a8 8 0 010 11.4" />
  </>,
);
