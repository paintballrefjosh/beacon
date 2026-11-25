import type { Fixture } from '@beacon/core';
import { useCallback, useEffect, useRef } from 'react';
import type { FixtureLookStore } from '../../lib/plan/look-store.js';
import type { FixtureLook } from '../../lib/plan/visual.js';

/** How often (ms) the readout catches up with the store at most. */
const READOUT_INTERVAL_MS = 150;

function write(node: HTMLElement, look: FixtureLook | undefined): void {
  if (!look) {
    for (const name of ['intensity', 'color', 'pan', 'tilt']) node.removeAttribute(`data-${name}`);
    node.setAttribute('data-lit', 'false');
    return;
  }
  node.setAttribute('data-intensity', String(Math.round(look.intensity * 1000) / 1000));
  node.setAttribute('data-color', look.hex);
  node.setAttribute('data-lit', String(look.alpha > 0));
  if (look.pan === null) node.removeAttribute('data-pan');
  else node.setAttribute('data-pan', String(Math.round(look.pan * 1000) / 1000));
  if (look.tilt === null) node.removeAttribute('data-tilt');
  else node.setAttribute('data-tilt', String(Math.round(look.tilt * 1000) / 1000));
}

export interface PlanLookReadoutProps {
  fixtures: readonly Pick<Fixture, 'id' | 'number' | 'name'>[];
  store: FixtureLookStore;
  /** Fixtures Live holds values on (`data-live-held`). */
  liveHeld?: ReadonlySet<string>;
}

/**
 * The look of every fixture as data attributes (`data-intensity`, `data-color`, `data-lit`,
 * `data-pan`, `data-tilt`) on a hidden list, one `li[data-fixture-id]` per fixture. The canvas
 * itself has no DOM per fixture, so this is what tests and tooling read. It follows the store
 * at most every 150 ms and only touches the fixtures that changed, so it costs next to nothing
 * even for a few hundred fixtures at the full 30 Hz stream.
 */
export function PlanLookReadout({ fixtures, store, liveHeld }: PlanLookReadoutProps) {
  const nodes = useRef(new Map<string, HTMLLIElement>());
  /** The look last written per fixture, to skip untouched ones. */
  const written = useRef(new Map<string, FixtureLook | undefined>());
  const refs = useRef(new Map<string, (node: HTMLLIElement | null) => void>());

  const refFor = useCallback(
    (id: string) => {
      let ref = refs.current.get(id);
      if (!ref) {
        ref = (node) => {
          if (node) {
            nodes.current.set(id, node);
            const look = store.get(id);
            write(node, look);
            written.current.set(id, look);
          } else {
            nodes.current.delete(id);
            written.current.delete(id);
          }
        };
        refs.current.set(id, ref);
      }
      return ref;
    },
    [store],
  );

  useEffect(() => {
    const flush = () => {
      for (const [id, node] of nodes.current) {
        const look = store.get(id);
        if (written.current.has(id) && written.current.get(id) === look) continue;
        write(node, look);
        written.current.set(id, look);
      }
    };
    flush();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = store.subscribe(() => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        flush();
      }, READOUT_INTERVAL_MS);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [store]);

  return (
    <ul hidden aria-hidden="true" data-testid="plan-fixture-state">
      {fixtures.map((fixture) => (
        <li
          key={fixture.id}
          ref={refFor(fixture.id)}
          data-fixture-id={fixture.id}
          data-fixture-number={fixture.number}
          data-fixture-name={fixture.name}
          data-live-held={liveHeld?.has(fixture.id) ? 'true' : undefined}
        />
      ))}
    </ul>
  );
}
