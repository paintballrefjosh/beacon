import { cuePasteValues, programmerSetValues } from '@beacon/core';
import { useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  copyAllLive,
  copyFixtures,
  countValues,
  pasteTargets,
  restrictClip,
} from '../lib/fixture-clipboard.js';
import type { FixtureClip, PasteFilter } from '../lib/fixture-clipboard.js';
import { clipFromLive } from '../lib/cue-clipboard.js';
import { cueClipboard } from '../state/cue-clipboard.js';
import { fixtureClipboard, useFixtureClip } from '../state/fixture-clipboard.js';
import { fixtureSelection, useFixtureSelection } from '../state/selection.js';
import { BRIEF_TOAST_MS, useToast } from '../ui/toast.js';
import { useEditTarget } from './edit-target.js';
import { useLiveCommand } from './live-command.js';
import { useProgrammer } from './programmer.js';
import { useProgramAction } from './program.js';
import { useFixtures } from './rig.js';
import { useCan, useMe } from './session.js';

export interface FixtureCopyPaste {
  /** Copy the selected fixtures' values from the edit target. `false`: nothing is selected. */
  copy: () => boolean;
  /** Copy everything Live holds (to this clipboard and to the cue clipboard). */
  copyAllLive: () => boolean;
  /** Paste into the edit target (the selected cue, or Live). `false`: nothing was pasted. */
  paste: () => Promise<boolean>;
  /** Paste only the chosen value types (and effects) into the edit target. */
  pasteSpecial: (filter: PasteFilter) => Promise<boolean>;
  /** A fixture clip is on the clipboard and the edit target may take it. */
  canPaste: boolean;
  /** Fixtures are selected, so Copy has something to copy. */
  canCopy: boolean;
}

/**
 * Copy and paste of fixture settings between cues and Live (SPEC §10.2): Ctrl+C copies the
 * selected fixtures' values (and the effects aimed at just them) from the edit target, Ctrl+V
 * merges them into the edit target. Both toast what happened. The keyboard handler is in
 * `state/shortcuts.tsx`; the menus of the plan and the fixture lists call these too.
 */
export function useFixtureCopyPaste(): FixtureCopyPaste {
  const { t } = useTranslation();
  const toast = useToast();
  const can = useCan();
  const me = useMe();
  const target = useEditTarget();
  const selection = useFixtureSelection();
  const fixtures = useFixtures();
  const buffer = useProgrammer();
  const live = useLiveCommand();
  const program = useProgramAction();
  const clip = useFixtureClip(me.actor.id);

  const profiles = useMemo(
    () => new Map((fixtures.data ?? []).map((f) => [f.id as string, f.profileId as string])),
    [fixtures.data],
  );
  const profileOf = useCallback((id: string) => profiles.get(id), [profiles]);

  // The handlers read the latest state through a ref, so a key listener never sees stale data.
  const latest = useRef({ target, buffer, selection, clip, profileOf });
  latest.current = { target, buffer, selection, clip, profileOf };

  const copy = useCallback((): boolean => {
    const now = latest.current;
    const chosen = fixtureSelection.get();
    if (chosen.length === 0) return false;
    const source =
      now.target.kind === 'cue'
        ? ({ kind: 'cue', number: now.target.cueNumber } as const)
        : ({ kind: 'live' } as const);
    const from =
      source.kind === 'live'
        ? t('fixtureClip.live')
        : t('fixtureClip.cue', { number: source.number });
    if (now.target.kind === 'many') {
      toast.push({ kind: 'info', durationMs: BRIEF_TOAST_MS, message: t('fixtureClip.selectOne') });
      return true;
    }
    const made = copyFixtures({
      values: now.target.values,
      effects: now.target.effects,
      selection: chosen,
      profileOf: now.profileOf,
      source,
    });
    if (!made) {
      toast.push({
        kind: 'info',
        message: t('fixtureClip.nothingToCopy', { from }),
      });
      return true;
    }
    fixtureClipboard.set(me.actor.id, made);
    toast.push({
      kind: 'success',
      durationMs: BRIEF_TOAST_MS,
      message: t('fixtureClip.copied', {
        fixtures: t('fixtureClip.fixtureCount', { count: made.fixtureIds.length }),
        values: t('live.valueCount', { count: countValues(made.values) }),
        from,
      }),
    });
    return true;
  }, [me.actor.id, toast, t]);

  const copyLive = useCallback((): boolean => {
    const now = latest.current;
    const made: FixtureClip | null = copyAllLive(
      now.buffer?.values,
      now.buffer?.effects ?? [],
      now.profileOf,
    );
    if (!made) return false;
    // Both clipboards: the cue sheet pastes it as a clip of Live, everything else as fixtures.
    fixtureClipboard.set(me.actor.id, made);
    cueClipboard.set(me.actor.id, clipFromLive(made.values, made.effects));
    toast.push({
      kind: 'success',
      durationMs: BRIEF_TOAST_MS,
      message: t('fixtureClip.copiedLive', {
        values: t('live.valueCount', { count: countValues(made.values) }),
      }),
    });
    return true;
  }, [me.actor.id, toast, t]);

  /** Paste a clip (the whole clipboard, or the part Paste special asked for) into the target. */
  const pasteWith = useCallback(
    async (filter: PasteFilter | null): Promise<boolean> => {
      const now = latest.current;
      const current = fixtureClipboard.get(me.actor.id);
      if (!current) {
        toast.push({ kind: 'info', durationMs: BRIEF_TOAST_MS, message: t('fixtureClip.empty') });
        return true;
      }
      const tgt = now.target;
      if (tgt.blocked === 'readOnly') return false;
      if (tgt.blocked !== null) {
        const reason =
          tgt.blocked === 'selectOne'
            ? t('fixtureClip.selectOne')
            : tgt.blocked === 'locked'
              ? t('editTarget.locked')
              : t('fixtureClip.loading');
        toast.push({ kind: 'info', message: t('fixtureClip.cannotPaste', { reason }) });
        return true;
      }
      const paste = pasteTargets(
        filter ? restrictClip(current, filter) : current,
        fixtureSelection.get(),
        now.profileOf,
      );
      const effects = paste.effects.length > 0 ? paste.effects : undefined;
      if (countValues(paste.values) === 0 && !effects) {
        toast.push({ kind: 'info', message: t('fixtureClip.nothingChosen') });
        return true;
      }
      const to =
        tgt.kind === 'cue'
          ? t('fixtureClip.cue', { number: tgt.cueNumber })
          : t('fixtureClip.live');
      const out =
        tgt.kind === 'cue' && tgt.cueId
          ? await program(cuePasteValues, {
              cueIds: [tgt.cueId],
              values: paste.values,
              ...(effects ? { effects } : {}),
            })
          : await live(programmerSetValues, {
              values: paste.values,
              ...(effects ? { effects } : {}),
            });
      if (!out) return true;
      toast.push({
        kind: 'success',
        durationMs: BRIEF_TOAST_MS,
        message: t('fixtureClip.pasted', {
          values: t('live.valueCount', { count: out.applied }),
          to,
        }),
      });
      return true;
    },
    [me.actor.id, toast, t, program, live],
  );
  const paste = useCallback(() => pasteWith(null), [pasteWith]);
  const pasteSpecial = useCallback((filter: PasteFilter) => pasteWith(filter), [pasteWith]);

  return {
    copy,
    copyAllLive: copyLive,
    paste,
    pasteSpecial,
    canCopy: selection.length > 0,
    canPaste: clip !== null && can('program.edit') && target.blocked === null,
  };
}
