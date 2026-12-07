import { bindingDelete, surfaceCancelLearn, surfaceLearn } from '@beacon/core';
import type { Binding } from '@beacon/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useClient } from '../api/session.js';
import { surfaceKeys, useSurfaceEvents, useSurfaces } from '../api/surfaces.js';
import { useCommand } from '../api/use-command.js';
import type { CuelistListItem } from '../api/program.js';
import { SurfaceActivity } from '../lib/surface-activity.js';
import { FRIENDLY_TARGETS, describeInput } from '../lib/surfaces.js';
import type { FriendlyTargetId } from '../lib/surfaces.js';
import { Button } from '../ui/button.js';
import { Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { useToast } from '../ui/toast.js';
import styles from './cuelist-midi-dialog.module.css';

/** The controls a cuelist offers to learn, in order (SPEC §12.1). */
const ROWS = [
  'go',
  'back',
  'release',
  'cuelistMaster',
] as const satisfies readonly FriendlyTargetId[];
type Row = (typeof ROWS)[number];

/**
 * MIDI (and OSC) controls of one cuelist: learn GO, Back, Release and the master straight from
 * the cuelist's tab menu. They are ordinary surface bindings, also listed on the Consoles page,
 * and refer to the cuelist by its number, so they work in every show.
 */
export function CuelistMidiDialog(props: { cuelist: CuelistListItem | null; onClose: () => void }) {
  const { cuelist, onClose } = props;
  const { t } = useTranslation();
  const toast = useToast();
  const client = useClient();
  const surfaces = useSurfaces();
  const [activity] = useState(() => new SurfaceActivity());
  const list = surfaces.data ?? [];
  const [surfaceId, setSurfaceId] = useState<string>('');
  const surface =
    list.find((candidate) => candidate.id === surfaceId) ??
    list.find((candidate) => candidate.enabled && candidate.status.connected) ??
    list[0];
  /** The row being learned and the surface it is armed on. */
  const [learning, setLearning] = useState<{ row: Row; surfaceId: string } | null>(null);
  const learningRef = useRef(learning);
  learningRef.current = learning;

  const stopLearning = useCallback(() => {
    const armed = learningRef.current;
    if (!armed) return;
    setLearning(null);
    void client.command(surfaceCancelLearn, { surfaceId: armed.surfaceId }).catch(() => undefined);
  }, [client]);
  // Closing the dialog disarms learn.
  useEffect(() => {
    if (!cuelist) stopLearning();
  }, [cuelist, stopLearning]);
  useEffect(() => stopLearning, [stopLearning]);

  useSurfaceEvents(activity, (event) => {
    if (learningRef.current?.surfaceId !== event.surfaceId) return;
    setLearning(null);
    toast.push({ kind: 'success', message: t('surfaces.learn.learned') });
  });

  const start = useCommand(surfaceLearn);
  const remove = useCommand(bindingDelete, { invalidate: [surfaceKeys.list] });

  if (!cuelist) return null;
  const canLearn = Boolean(surface?.enabled && surface.status.connected);
  const bindingsOf = (row: Row): { binding: Binding; surfaceName: string }[] => {
    const target = FRIENDLY_TARGETS.find((entry) => entry.id === row);
    if (!target) return [];
    return list.flatMap((candidate) =>
      candidate.bindings
        .filter(
          (binding) =>
            binding.command === target.command && binding.args['cuelistNumber'] === cuelist.number,
        )
        .map((binding) => ({ binding, surfaceName: candidate.name })),
    );
  };
  const learn = (row: Row) => {
    const target = FRIENDLY_TARGETS.find((entry) => entry.id === row);
    if (!target || !surface) return;
    stopLearning();
    start.mutate(
      {
        surfaceId: surface.id,
        target: {
          command: target.command,
          args: { cuelistNumber: cuelist.number },
          behavior: target.behavior,
        },
      },
      { onSuccess: () => setLearning({ row, surfaceId: surface.id }) },
    );
  };

  return (
    <Modal
      open
      onOpenChange={(next) => !next && onClose()}
      title={t('cuelistMidi.title', { name: cuelist.name })}
      description={t('cuelistMidi.intro', { number: cuelist.number })}
      footer={
        <Button size="touch" onClick={onClose}>
          {t('common.close')}
        </Button>
      }
    >
      {list.length === 0 ? (
        <p>{t('cuelistMidi.noSurfaces')}</p>
      ) : (
        <>
          <Field label={t('cuelistMidi.surface')}>
            <select
              className={controls.select}
              value={surface?.id ?? ''}
              onChange={(event) => {
                stopLearning();
                setSurfaceId(event.target.value);
              }}
            >
              {list.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.name}
                  {candidate.status.connected ? '' : ` (${t('cuelistMidi.offline')})`}
                </option>
              ))}
            </select>
          </Field>
          {!canLearn ? <p className={styles.note}>{t('surfaces.learn.needsConnection')}</p> : null}
          <table className={styles.table}>
            <tbody>
              {ROWS.map((row) => {
                const bound = bindingsOf(row);
                const armed = learning?.row === row;
                return (
                  <tr key={row} data-row={row}>
                    <th scope="row">{t(`cuelistMidi.row.${row}`)}</th>
                    <td>
                      {bound.length === 0 ? (
                        <span className={styles.note}>{t('cuelistMidi.notMapped')}</span>
                      ) : (
                        <ul className={styles.bindings}>
                          {bound.map(({ binding, surfaceName }) => (
                            <li key={binding.id}>
                              <span>
                                {describeInput(t, binding.input)}
                                <span className={styles.note}> · {surfaceName}</span>
                              </span>
                              <Button
                                variant="ghost"
                                aria-label={t('cuelistMidi.remove', {
                                  control: describeInput(t, binding.input),
                                })}
                                disabled={remove.isPending}
                                onClick={() => remove.mutate({ bindingId: binding.id })}
                              >
                                ×
                              </Button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                    <td className={styles.action}>
                      {armed ? (
                        <span className={styles.waiting} role="status">
                          {t('surfaces.learn.waiting')}
                          <Button onClick={stopLearning}>{t('surfaces.learn.cancel')}</Button>
                        </span>
                      ) : (
                        <Button
                          disabled={!canLearn || start.isPending}
                          aria-label={t('cuelistMidi.learn', {
                            control: t(`cuelistMidi.row.${row}`),
                          })}
                          onClick={() => learn(row)}
                        >
                          {t('surfaces.learn.start')}
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </Modal>
  );
}
