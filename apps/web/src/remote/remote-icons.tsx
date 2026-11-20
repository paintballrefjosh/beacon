import { makeIcon } from '../ui/icons.js';

export const ChevronLeftIcon = makeIcon(<path d="M15 5l-7 7 7 7" />);
export const ChevronRightIcon = makeIcon(<path d="M9 5l7 7-7 7" />);
export const BulbIcon = makeIcon(
  <>
    <path d="M9 18h6M10 21h4" />
    <path d="M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z" />
  </>,
);
export const FlashIcon = makeIcon(<path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" />);
export const HashIcon = makeIcon(<path d="M5 9h14M5 15h14M10 4L8 20M16 4l-2 16" />);
export const PhoneIcon = makeIcon(
  <>
    <rect x="7" y="2" width="10" height="20" rx="2" />
    <path d="M11 18h2" />
  </>,
);
