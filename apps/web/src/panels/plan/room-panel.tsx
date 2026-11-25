import { ROOM_BAR_TYPES } from '@beacon/core';
import type { RoomObject } from '@beacon/core';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TranslationKey } from '../../i18n/index.js';
import type { RoomEditor, RoomUpdate } from '../../lib/plan/room-editor.js';
import { isLine, labelWidth } from '../../lib/plan/room-geometry.js';
import { Button } from '../../ui/button.js';
import controls from '../../ui/controls.module.css';
import { CommitField } from '../commit-field.js';
import styles from './room.module.css';

export interface RoomPanelProps {
  /** The selected objects. */
  selected: readonly RoomObject[];
  total: number;
  editor: RoomEditor;
  update: (updates: RoomUpdate[]) => Promise<void>;
  /** Changes when a new object was placed: the name field takes focus. */
  focusName: number;
}

const round2 = (n: number): string => String(Math.round(n * 100) / 100);

/** Parse a number the way people type it (a comma decimal is fine); `null` when it is not one. */
function parse(text: string): number | null {
  const n = Number(text.trim().replace(',', '.'));
  return text.trim() !== '' && Number.isFinite(n) ? n : null;
}

/** The properties of the selected room objects, and what can be done with them. */
export function RoomPanel({ selected, total, editor, update, focusName }: RoomPanelProps) {
  const { t } = useTranslation();
  const only = selected.length === 1 ? (selected[0] as RoomObject) : null;
  const ids = selected.map((o) => o.id);

  return (
    <aside
      className={styles.panel}
      aria-label={t('plan.room.panel.title')}
      data-testid="room-panel"
    >
      <div className={styles.head}>
        <h3 className={styles.title}>{t('plan.room.panel.title')}</h3>
        <span className={styles.badge}>{t('plan.room.panel.count', { count: total })}</span>
      </div>
      {selected.length === 0 ? (
        <p className={styles.hint}>{t('plan.room.panel.empty')}</p>
      ) : only ? (
        <SingleProperties object={only} update={update} focusName={focusName} />
      ) : (
        <p className={styles.hint}>{t('plan.room.panel.many', { count: selected.length })}</p>
      )}
      {selected.length > 0 ? (
        <div className={styles.actions}>
          <Button onClick={() => void editor.duplicate(ids)}>
            {t('plan.room.menu.duplicate')}
          </Button>
          <Button
            variant="danger"
            disabled={selected.every((o) => o.locked)}
            onClick={() => void editor.remove(ids)}
          >
            {t('plan.room.menu.delete')}
          </Button>
          <Button onClick={() => void editor.order(ids, 'forward')}>
            {t('plan.room.menu.forward')}
          </Button>
          <Button onClick={() => void editor.order(ids, 'backward')}>
            {t('plan.room.menu.backward')}
          </Button>
          <Button onClick={() => void editor.rotateSelection(-15)}>
            {t('plan.room.panel.rotateCw')}
          </Button>
          <Button onClick={() => void editor.rotateSelection(15)}>
            {t('plan.room.panel.rotateCcw')}
          </Button>
        </div>
      ) : null}
      {selected.length > 1 ? (
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={selected.every((o) => o.locked)}
            onChange={(event) => void editor.setLocked(ids, event.target.checked)}
          />
          {t('plan.room.panel.locked')}
        </label>
      ) : null}
    </aside>
  );
}

function SingleProperties({
  object,
  update,
  focusName,
}: {
  object: RoomObject;
  update: (updates: RoomUpdate[]) => Promise<void>;
  focusName: number;
}) {
  const { t } = useTranslation();
  const { locked } = object;
  const apply = (change: Omit<RoomUpdate, 'id'>) => update([{ id: object.id, ...change }]);
  const number =
    (
      key: 'x' | 'y' | 'widthM' | 'depthM' | 'heightM' | 'rotationDeg',
      min: number,
      max: number,
      extra?: (value: number) => Omit<RoomUpdate, 'id'>,
    ) =>
    (text: string): string | null => {
      const n = parse(text);
      if (n === null || n < min || n > max) return t('plan.room.panel.invalid', { min, max });
      void apply({ [key]: n, ...extra?.(n) });
      return null;
    };
  const bar = ROOM_BAR_TYPES.includes(object.type);
  const line = isLine(object.type);
  const derivedWidth = line || object.type === 'chair-row' || object.type === 'label';

  return (
    <>
      <NameField
        label={t('plan.room.panel.name')}
        value={object.name}
        disabled={false}
        focusToken={focusName}
        onCommit={(name) => {
          void apply({
            name,
            ...(object.type === 'label' ? { widthM: labelWidth(name, object.depthM) } : {}),
          });
        }}
      />
      <p className={styles.hint}>{t(`plan.room.tools.${object.type}` as TranslationKey)}</p>
      <div className={styles.grid}>
        <CommitField
          label={t('plan.room.panel.x')}
          unit="m"
          type="number"
          value={round2(object.x)}
          mixed={false}
          disabled={locked}
          onCommit={number('x', -10000, 10000)}
        />
        <CommitField
          label={t('plan.room.panel.y')}
          unit="m"
          type="number"
          value={round2(object.y)}
          mixed={false}
          disabled={locked}
          onCommit={number('y', -10000, 10000)}
        />
        <CommitField
          label={t('plan.room.panel.width')}
          unit="m"
          type="number"
          value={round2(object.widthM)}
          mixed={false}
          disabled={locked || derivedWidth}
          onCommit={number('widthM', 0.05, 1000)}
        />
        <CommitField
          label={
            object.type === 'label' ? t('plan.room.panel.textSize') : t('plan.room.panel.depth')
          }
          unit="m"
          type="number"
          value={round2(object.depthM)}
          mixed={false}
          disabled={locked || line}
          onCommit={number(
            'depthM',
            0.05,
            1000,
            object.type === 'label' ? (n) => ({ widthM: labelWidth(object.name, n) }) : undefined,
          )}
        />
        <CommitField
          label={t('plan.room.panel.height')}
          unit="m"
          type="number"
          value={round2(object.heightM)}
          mixed={false}
          disabled={locked}
          onCommit={number('heightM', 0, 100)}
        />
        <CommitField
          label={t('plan.room.panel.rotation')}
          unit="°"
          type="number"
          value={round2(object.rotationDeg)}
          mixed={false}
          disabled={locked}
          onCommit={number('rotationDeg', -360, 360)}
        />
        <CommitField
          label={bar ? t('plan.room.panel.elevationBar') : t('plan.room.panel.elevation')}
          unit="m"
          type="number"
          value={round2(object.elevationM ?? 0)}
          mixed={false}
          disabled={locked}
          onCommit={(text) => {
            const n = parse(text);
            if (n === null || n < 0 || n > 100)
              return t('plan.room.panel.invalid', { min: 0, max: 100 });
            void apply({ elevationM: n === 0 && !bar ? null : n });
            return null;
          }}
        />
        {object.type === 'chair-row' ? (
          <>
            <CommitField
              label={t('plan.room.panel.count')}
              type="number"
              value={String(object.count ?? 1)}
              mixed={false}
              disabled={locked}
              onCommit={(text) => {
                const n = parse(text);
                if (n === null || !Number.isInteger(n) || n < 1 || n > 200) {
                  return t('plan.room.panel.invalid', { min: 1, max: 200 });
                }
                void apply({ count: n });
                return null;
              }}
            />
            <CommitField
              label={t('plan.room.panel.spacing')}
              unit="m"
              type="number"
              value={round2(object.spacingM ?? 0.55)}
              mixed={false}
              disabled={locked}
              onCommit={(text) => {
                const n = parse(text);
                if (n === null || n < 0.1 || n > 5) {
                  return t('plan.room.panel.invalid', { min: 0.1, max: 5 });
                }
                void apply({ spacingM: n });
                return null;
              }}
            />
          </>
        ) : null}
      </div>
      <div className={controls.field}>
        <span className={controls.label}>{t('plan.room.panel.color')}</span>
        <div className={styles.colorRow}>
          <input
            type="color"
            aria-label={t('plan.room.panel.color')}
            disabled={locked}
            value={object.color ?? '#9fadba'}
            onChange={(event) => void apply({ color: event.target.value })}
          />
          <Button disabled={locked || !object.color} onClick={() => void apply({ color: null })}>
            {t('plan.room.panel.defaultColor')}
          </Button>
        </div>
      </div>
      <label className={controls.checkbox}>
        <input
          type="checkbox"
          checked={object.locked}
          onChange={(event) => void apply({ locked: event.target.checked })}
        />
        {t('plan.room.panel.locked')}
      </label>
    </>
  );
}

function NameField({
  label,
  value,
  disabled,
  focusToken,
  onCommit,
}: {
  label: string;
  value: string;
  disabled: boolean;
  focusToken: number;
  onCommit: (value: string) => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(value);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(value);
  }, [value]);
  // A newly placed object asks for its name.
  useEffect(() => {
    if (focusToken > 0) {
      input.current?.focus();
      input.current?.select();
    }
  }, [focusToken]);
  const commit = () => {
    focused.current = false;
    const next = text.trim();
    if (next !== value) onCommit(next);
  };
  return (
    <div className={controls.field}>
      <label className={controls.label} htmlFor={id}>
        {label}
      </label>
      <input
        ref={input}
        id={id}
        className={controls.input}
        value={text}
        disabled={disabled}
        maxLength={100}
        onFocus={() => {
          focused.current = true;
        }}
        onBlur={commit}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
          if (event.key === 'Escape') {
            setText(value);
            event.currentTarget.blur();
          }
        }}
      />
    </div>
  );
}
