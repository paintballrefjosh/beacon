import { decodeOutputFrame } from '@beacon/client';
import type { OutputFrameWire } from '@beacon/client';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOutputConfig } from '../api/queries.js';
import { useTopic } from '../api/session.js';
import { DMX_CHANNELS } from '../lib/dmx.js';
import type { ValueMode } from '../lib/dmx.js';
import { Button } from '../ui/button.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { GridIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { OutputGrid } from './output-grid.js';
import { definePanel } from './panel-definition.js';

const EMPTY = new Uint8Array(DMX_CHANNELS);
const FALLBACK_UNIVERSES = Array.from({ length: 16 }, (_, index) => index + 1);

function OutputMonitorPanel() {
  const { t } = useTranslation();
  const config = useOutputConfig();
  const [universe, setUniverse] = useState(1);
  const [mode, setMode] = useState<ValueMode>('raw');
  const [frame, setFrame] = useState<Uint8Array>(EMPTY);

  const universes = config.data
    ? config.data.universes.map((entry) => entry.universe).sort((a, b) => a - b)
    : FALLBACK_UNIVERSES;
  const choices = universes.includes(universe)
    ? universes
    : [...universes, universe].sort((a, b) => a - b);

  useEffect(() => {
    setFrame(EMPTY);
  }, [universe]);

  const onFrame = useCallback(
    (wire: OutputFrameWire) => {
      if (wire.universe !== universe) return;
      setFrame(decodeOutputFrame(wire).data);
    },
    [universe],
  );
  useTopic(`output:${universe}`, onFrame);

  const litCount = frame.reduce((count, value) => count + (value > 0 ? 1 : 0), 0);

  return (
    <div className={panel.root}>
      <div className={panel.toolbar}>
        <Field label={t('outputMonitor.universe')}>
          <select
            className={controls.select}
            value={universe}
            onChange={(event) => setUniverse(Number(event.target.value))}
          >
            {choices.map((value) => (
              <option key={value} value={value}>
                {t('outputMonitor.universeOption', { universe: value })}
              </option>
            ))}
          </select>
        </Field>
        <div className={panel.section}>
          <span className={controls.label} id="value-mode-label">
            {t('outputMonitor.values')}
          </span>
          <div role="group" aria-labelledby="value-mode-label" className={panel.toolbar}>
            <Button
              variant={mode === 'raw' ? 'primary' : 'default'}
              aria-pressed={mode === 'raw'}
              onClick={() => setMode('raw')}
            >
              0–255
            </Button>
            <Button
              variant={mode === 'percent' ? 'primary' : 'default'}
              aria-pressed={mode === 'percent'}
              onClick={() => setMode('percent')}
            >
              %
            </Button>
          </div>
        </div>
        <span className={panel.spacer} />
        <span className={panel.muted} aria-live="polite">
          {t('outputMonitor.active', { count: litCount })}
        </span>
      </div>
      <OutputGrid values={frame} mode={mode} label={t('outputMonitor.gridLabel', { universe })} />
    </div>
  );
}

export const outputMonitorPanel = definePanel({
  id: 'outputMonitor',
  titleKey: 'panels.outputMonitor.title',
  descriptionKey: 'panels.outputMonitor.description',
  icon: GridIcon,
  component: OutputMonitorPanel,
  permission: 'show.view',
});
