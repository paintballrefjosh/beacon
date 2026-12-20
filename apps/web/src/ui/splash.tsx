import styles from './splash.module.css';

/**
 * The start-up screen: shown while Beacon loads (before sign-in is known) and while the server
 * is not answering yet. `message` says what is happening, so a slow start is not a blank page.
 */
export function SplashScreen({ name, message }: { name: string; message: string }) {
  return (
    <main className={styles.splash} data-testid="splash">
      <svg className={styles.mark} width="64" height="64" viewBox="0 0 32 32" aria-hidden="true">
        <circle cx="16" cy="16" r="5" fill="currentColor" />
        <path
          d="M16 4v5M16 23v5M4 16h5M23 16h5M7.5 7.5l3.5 3.5M21 21l3.5 3.5M24.5 7.5L21 11M11 21l-3.5 3.5"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
      <h1 className={styles.name}>{name}</h1>
      <div className={styles.bar} aria-hidden="true" />
      <p className={styles.message} role="status">
        {message}
      </p>
    </main>
  );
}
