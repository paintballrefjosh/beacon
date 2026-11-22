import * as RadixDialog from '@radix-ui/react-dialog';
import { createContext, useContext, useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from './button.js';
import { Field } from './field.js';
import controls from './controls.module.css';
import styles from './dialog.module.css';

/**
 * Where dialogs mount. Panels that live in a pop-out window provide their own document's
 * `body` here, so a dialog opens in the window the user is working in.
 */
export const PortalContainerContext = createContext<HTMLElement | null>(null);

export interface ModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children?: ReactNode;
  footer?: ReactNode;
  /** A wider dialog for forms with tables and previews. */
  wide?: boolean;
  /** Called when Esc is pressed; call `preventDefault` to keep the dialog open. */
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
  /** Focus is about to return to what had it before; `preventDefault` to place it yourself. */
  onCloseAutoFocus?: (event: Event) => void;
}

export function Modal({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  wide,
  onEscapeKeyDown,
  onCloseAutoFocus,
}: ModalProps) {
  const container = useContext(PortalContainerContext);
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal container={container}>
        <RadixDialog.Overlay className={styles.overlay} />
        <RadixDialog.Content
          className={wide ? `${styles.content} ${styles.wide}` : styles.content}
          {...(onEscapeKeyDown ? { onEscapeKeyDown } : {})}
          {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}
          {...(description ? {} : { 'aria-describedby': undefined })}
        >
          <RadixDialog.Title className={styles.title}>{title}</RadixDialog.Title>
          {description ? (
            <RadixDialog.Description className={styles.description}>
              {description}
            </RadixDialog.Description>
          ) : null}
          <div className={styles.body}>{children}</div>
          {footer ? <div className={styles.footer}>{footer}</div> : null}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  message: string;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
}

export function ConfirmDialog(props: ConfirmDialogProps) {
  const { t } = useTranslation();
  const { open, onOpenChange, title, message, confirmLabel, danger, busy, onConfirm } = props;
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={message}
      footer={
        <>
          <Button size="touch" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant={danger ? 'danger' : 'primary'}
            disabled={busy}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </>
      }
    />
  );
}

export interface PromptDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  label: string;
  initialValue?: string;
  confirmLabel: string;
  busy?: boolean;
  optional?: boolean;
  onSubmit: (value: string) => void;
}

export function PromptDialog(props: PromptDialogProps) {
  const { t } = useTranslation();
  const {
    open,
    onOpenChange,
    title,
    label,
    initialValue = '',
    confirmLabel,
    busy,
    optional,
  } = props;
  const [value, setValue] = useState(initialValue);
  useEffect(() => {
    if (open) setValue(initialValue);
  }, [open, initialValue]);
  const trimmed = value.trim();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (trimmed || optional) props.onSubmit(trimmed);
  };
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={title}>
      <form onSubmit={submit} className={styles.form}>
        <Field label={label}>
          <input
            className={controls.input}
            value={value}
            autoFocus
            maxLength={200}
            onChange={(event) => setValue(event.target.value)}
          />
        </Field>
        <div className={styles.footer}>
          <Button size="touch" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant="primary"
            type="submit"
            disabled={busy || (!optional && !trimmed)}
          >
            {confirmLabel}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
