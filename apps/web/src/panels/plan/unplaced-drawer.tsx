import type { Fixture } from '@beacon/core';
import { useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { toZoomed } from '../../state/ui-zoom.js';
import { Button } from '../../ui/button.js';
import { useFixtureMenu } from '../fixture-menu.js';
import styles from './unplaced-drawer.module.css';

export interface UnplacedDrawerProps {
  fixtures: readonly Fixture[];
  selection: readonly string[];
  canEdit: boolean;
  onToggleSelect: (id: string) => void;
  /** A fixture was released at a page position; the panel decides whether that is on the plan. */
  onDrop: (id: string, clientX: number, clientY: number, bypassSnap: boolean) => void;
  onPlaceAll: () => void;
}

interface Dragging {
  id: string;
  x: number;
  y: number;
  moved: boolean;
}

/** Fixtures that have no position yet; drag one onto the plan to place it. */
export function UnplacedDrawer(props: UnplacedDrawerProps) {
  const { t } = useTranslation();
  const [drag, setDrag] = useState<Dragging | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const dragged = props.fixtures.find((f) => f.id === drag?.id);
  const fixtureMenu = useFixtureMenu();

  const onPointerDown = (event: ReactPointerEvent<HTMLLIElement>, id: string) => {
    if (event.button !== 0) return;
    start.current = { x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDrag({ id, x: event.clientX, y: event.clientY, moved: false });
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLLIElement>) => {
    if (!drag || !start.current) return;
    const moved =
      drag.moved ||
      Math.hypot(event.clientX - start.current.x, event.clientY - start.current.y) > 5;
    setDrag({ ...drag, x: event.clientX, y: event.clientY, moved });
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLLIElement>) => {
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    const current = drag;
    setDrag(null);
    start.current = null;
    if (!current) return;
    if (!current.moved) props.onToggleSelect(current.id);
    else if (props.canEdit) props.onDrop(current.id, event.clientX, event.clientY, event.altKey);
  };

  return (
    <aside className={styles.drawer} aria-label={t('plan.unplaced.title')}>
      <div className={styles.head}>
        <h3 className={styles.title}>{t('plan.unplaced.title')}</h3>
        <span className={styles.count}>{props.fixtures.length}</span>
      </div>
      <p className={styles.hint}>{t('plan.unplaced.hint')}</p>
      {props.canEdit && props.fixtures.length > 0 ? (
        <Button onClick={props.onPlaceAll}>{t('plan.unplaced.placeAll')}</Button>
      ) : null}
      <ul className={styles.list}>
        {props.fixtures.map((fixture) => (
          <li
            key={fixture.id}
            className={`${styles.item} ${props.selection.includes(fixture.id) ? styles.selected : ''}`}
            data-testid={`unplaced-${fixture.id}`}
            onContextMenu={fixtureMenu.onContextMenu(fixture.id)}
            onPointerDown={(event) => onPointerDown(event, fixture.id)}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={() => setDrag(null)}
          >
            <span className={styles.number}>{fixture.number}</span>
            <span className={styles.name}>{fixture.name}</span>
          </li>
        ))}
      </ul>
      {drag?.moved && dragged ? (
        <div
          className={styles.ghost}
          style={{ left: toZoomed(drag.x), top: toZoomed(drag.y) }}
          aria-hidden="true"
        >
          {dragged.number}
        </div>
      ) : null}
      {fixtureMenu.menu}
    </aside>
  );
}
