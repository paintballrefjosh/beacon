import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './toast.module.css';

export type ToastKind = 'info' | 'success' | 'warning' | 'error';

/** Confirmations of the user's own action (recorded, undone): visible, but out of the way. */
export const BRIEF_TOAST_MS = 2500;

/** Default lifetime by kind: successes are brief, warnings and errors stay readable. */
const DEFAULT_DURATION_MS: Record<ToastKind, number> = {
  success: 3500,
  info: 5000,
  warning: 8000,
  error: 8000,
};

export interface ToastInput {
  kind?: ToastKind;
  message: string;
  /** Milliseconds before it disappears; 0 keeps it until dismissed. Default depends on the kind. */
  durationMs?: number;
  /** A button on the toast ("Review"); pressing it also dismisses the toast. */
  action?: { label: string; onClick: () => void };
}

interface ToastItem extends ToastInput {
  id: number;
  kind: ToastKind;
}

export interface ToastApi {
  push: (toast: ToastInput) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

const NOOP_API: ToastApi = { push: () => undefined };

/** Push a toast from anywhere under {@link ToastProvider} (a no-op outside one). */
export function useToast(): ToastApi {
  return useContext(ToastContext) ?? NOOP_API;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const running = timers.current;
    return () => {
      for (const timer of running) clearTimeout(timer);
      running.clear();
    };
  }, []);

  const dismiss = useCallback((id: number) => {
    setItems((current) => current.filter((item) => item.id !== id));
  }, []);

  const api = useMemo<ToastApi>(
    () => ({
      push(toast) {
        const id = nextId.current++;
        const item: ToastItem = { ...toast, id, kind: toast.kind ?? 'info' };
        setItems((current) => [...current.slice(-4), item]);
        const duration = toast.durationMs ?? DEFAULT_DURATION_MS[item.kind];
        if (duration <= 0) return;
        const timer = setTimeout(() => {
          timers.current.delete(timer);
          dismiss(id);
        }, duration);
        timers.current.add(timer);
      },
    }),
    [dismiss],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className={styles.region} role="region" aria-label={t('toast.region')}>
        {items.map((item) => (
          <div
            key={item.id}
            className={`${styles.toast} ${styles[item.kind]}`}
            role={item.kind === 'error' || item.kind === 'warning' ? 'alert' : 'status'}
          >
            <span className={styles.message}>{item.message}</span>
            {item.action ? (
              <button
                type="button"
                className={styles.action}
                onClick={() => {
                  item.action?.onClick();
                  dismiss(item.id);
                }}
              >
                {item.action.label}
              </button>
            ) : null}
            <button
              type="button"
              className={styles.close}
              aria-label={t('toast.dismiss')}
              onClick={() => dismiss(item.id)}
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
