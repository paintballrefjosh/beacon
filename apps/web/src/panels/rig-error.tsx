import { useTranslation } from 'react-i18next';
import type { DescribedError } from '../lib/command-errors.js';
import { Button } from '../ui/button.js';
import { controlStyles } from '../ui/field.js';

/**
 * A command failure shown inline in a dialog: the headline, the detail lines (for example the
 * overlapping fixtures) and, for overlaps, the "patch anyway" retry for intentional double-patching.
 */
export function RigError({
  error,
  onForce,
  busy,
}: {
  error: DescribedError;
  /** Retry the command with `allowOverlap`. Only offered for overlap refusals. */
  onForce?: (() => void) | undefined;
  busy?: boolean | undefined;
}) {
  const { t } = useTranslation();
  return (
    <div className={controlStyles.errorBanner} role="alert">
      <strong>{error.message}</strong>
      {error.details.length > 0 ? (
        <ul>
          {error.details.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : null}
      {error.overlaps && onForce ? (
        <div style={{ marginTop: 'var(--space-2)' }}>
          <Button variant="danger" disabled={busy} onClick={onForce}>
            {t('patch.allowDoublePatch')}
          </Button>
          <p style={{ margin: 'var(--space-1) 0 0', color: 'var(--text-muted)' }}>
            {t('patch.doublePatchHint')}
          </p>
        </div>
      ) : null}
    </div>
  );
}
