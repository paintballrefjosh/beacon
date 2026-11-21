export interface BeaconLogoProps {
  size?: number;
  className?: string;
}

/**
 * The Beacon lighthouse. Same geometry as the Windows package icon and the favicon
 * (`packaging/make-icons.mjs`), without the dark tile: the colors come from the theme tokens so
 * it reads in the dark, dim and light themes. Decorative: the brand text next to it names the app.
 */
export function BeaconLogo({ size = 28, className }: BeaconLogoProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      className={className}
      style={{ flexShrink: 0 }}
      aria-hidden="true"
      focusable="false"
      data-testid="beacon-logo"
    >
      <polygon points="32,20 3,7 3,33" fill="var(--accent)" fillOpacity={0.55} />
      <polygon points="32,20 61,7 61,33" fill="var(--accent)" fillOpacity={0.55} />
      <polygon points="26,30 38,30 43,58 21,58" fill="var(--text)" />
      <polygon points="24.4,38 39.6,38 41,45 23,45" fill="var(--danger)" />
      <polygon points="22.2,51 41.8,51 43,58 21,58" fill="var(--danger)" />
      <polygon points="24,28 40,28 38,31 26,31" fill="var(--bg-surface)" />
      <circle cx="32" cy="21" r="7.5" fill="var(--accent)" />
    </svg>
  );
}
