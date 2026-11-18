import { ROLES } from '@beacon/core';
import type { Role } from '@beacon/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '../i18n/format.js';
import { Button } from '../ui/button.js';
import { Modal } from '../ui/dialog.js';
import controls from '../ui/controls.module.css';
import type { PublishedDefaults } from './layout-store.js';

export interface PublishLayoutDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Publish the layout on screen as the role's default, or withdraw the role's default. */
  mode: 'publish' | 'unpublish';
  defaults: PublishedDefaults;
  busy: boolean;
  onConfirm: (role: Role) => void;
}

/** Admin: choose the role whose default layout is published or withdrawn (SPEC §10.1). */
export function PublishLayoutDialog(props: PublishLayoutDialogProps) {
  const { t } = useTranslation();
  const { open, onOpenChange, mode, defaults, busy, onConfirm } = props;
  const roles = mode === 'unpublish' ? ROLES.filter((role) => defaults[role]) : ROLES;
  const [role, setRole] = useState<Role | null>(null);
  useEffect(() => {
    if (open) setRole(roles[0] ?? null);
  }, [open, mode, defaults]);

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t(mode === 'publish' ? 'layout.publishTitle' : 'layout.unpublishTitle')}
      description={t(mode === 'publish' ? 'layout.publishMessage' : 'layout.unpublishMessage')}
      footer={
        <>
          <Button size="touch" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant={mode === 'publish' ? 'primary' : 'danger'}
            disabled={busy || role === null}
            onClick={() => role && onConfirm(role)}
          >
            {t(mode === 'publish' ? 'layout.publishConfirm' : 'layout.unpublishConfirm')}
          </Button>
        </>
      }
    >
      {roles.length === 0 ? (
        <p>{t('layout.noDefaults')}</p>
      ) : (
        <div role="radiogroup" aria-label={t('layout.role')} className={controls.field}>
          {roles.map((candidate) => {
            const published = defaults[candidate];
            return (
              <label key={candidate} className={controls.checkbox}>
                <input
                  type="radio"
                  name="layout-role"
                  value={candidate}
                  checked={role === candidate}
                  onChange={() => setRole(candidate)}
                />
                <span>
                  {t(`roles.${candidate}`)}
                  {published ? (
                    <span className={controls.hint}>
                      {' '}
                      {t('layout.publishedAs', {
                        name: published.name,
                        time: formatDateTime(published.updatedAt),
                      })}
                    </span>
                  ) : null}
                </span>
              </label>
            );
          })}
        </div>
      )}
    </Modal>
  );
}
