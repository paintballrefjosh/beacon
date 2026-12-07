import { presetRecordFromOutput } from '@beacon/core';
import type { Preset, PresetFamily } from '@beacon/core';
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useCuelist, usePresetCategories, usePresets, useProgramRun } from '../api/program.js';
import { useProgrammer } from '../api/programmer.js';
import { cueEffectCount } from '../lib/cue-look.js';
import { errorMessage } from '../lib/errors.js';
import { FALLBACK_CATEGORIES, FAMILY_ORDER, allowsVenuePresets } from '../lib/preset-categories.js';
import { editTarget } from '../state/edit-target.js';
import type { EditTargetState } from '../state/edit-target.js';
import { fixtureSelection, useFixtureSelection } from '../state/selection.js';
import { flushSelectionSync } from '../state/selection-sync.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import dialogStyles from '../ui/dialog.module.css';
import { Field } from '../ui/field.js';
import { BRIEF_TOAST_MS, useToast } from '../ui/toast.js';
import styles from './pool.module.css';

export interface RecordPresetDialogProps {
  open: boolean;
  onClose: () => void;
  /** Category to preselect. */
  category?: string | undefined;
  /** An existing preset to update: its category, number, scope and name are used. */
  over?: Preset | undefined;
}

/**
 * Record a preset from the current values (`preset.recordFromOutput`), for the selected fixtures
 * or all of them, keeping the value types that are ticked (a category's own types are ticked to
 * start with). The values come from the edit target at the moment the dialog opens, which the
 * dialog names: the target cue's resolved values (its own and carried ones), or Live (what is
 * playing now, with intensity before the masters). With several cues selected there is no one
 * set of values, so nothing can be recorded. With `over` it updates that preset (the
 * right-click "Update from current values").
 */
export function RecordPresetDialog({ open, onClose, category, over }: RecordPresetDialogProps) {
  const { t } = useTranslation();
  const run = useProgramRun();
  const toast = useToast();
  const presets = usePresets();
  const categories = usePresetCategories();
  const selection = useFixtureSelection();
  const list = categories.data ?? FALLBACK_CATEGORIES;
  // Where the values come from: the edit target when the dialog was opened.
  const [from, setFrom] = useState<EditTargetState>(editTarget.get);
  const cueTarget = from.kind === 'cue' ? from : null;
  const cuelist = useCuelist(open && cueTarget ? cueTarget.cuelistId : null);
  const cue = cuelist.data?.cues.find((c) => c.id === cueTarget?.cueId) ?? null;
  const buffer = useProgrammer();
  const cueEffects = useMemo(
    () =>
      cuelist.data && cueTarget
        ? cueEffectCount(cuelist.data, cueTarget.cueId, presets.data ?? [])
        : 0,
    [cuelist.data, cueTarget, presets.data],
  );
  const effectCount = from.kind === 'live' ? (buffer?.effects.length ?? 0) : cueEffects;
  const [source, setSource] = useState<'selected' | 'all'>('selected');
  const [cat, setCat] = useState('All');
  const [families, setFamilies] = useState<ReadonlySet<PresetFamily>>(new Set());
  const [number, setNumber] = useState('');
  const [name, setName] = useState('');
  const [scope, setScope] = useState<'' | 'show' | 'venue'>('');
  const [global, setGlobal] = useState(false);
  const [merge, setMerge] = useState(false);
  const [includeEffects, setIncludeEffects] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const familiesOfCategory = (id: string): ReadonlySet<PresetFamily> =>
    new Set(list.find((c) => c.id === id)?.families ?? FAMILY_ORDER);

  useEffect(() => {
    if (!open) return;
    setFrom(editTarget.get());
    const start = over?.category ?? category ?? 'All';
    setCat(start);
    setFamilies(familiesOfCategory(start));
    setSource(fixtureSelection.get().length > 0 ? 'selected' : 'all');
    setIncludeEffects(false);
    setNumber(over ? String(over.number) : '');
    setName(over?.name ?? '');
    setScope(over?.scope ?? '');
    // Colors are kept per fixture type by default (SPEC §4.6); an update keeps how it was stored.
    setGlobal(over ? Object.keys(over.values.byProfile).length > 0 : start === 'Color');
    setMerge(false);
    setConfirming(false);
    setError(null);
    // The defaults are picked when the dialog opens, not when the lists refresh.
  }, [open, category, over]);

  const chooseCategory = (id: string) => {
    setCat(id);
    if (!over) setGlobal(id === 'Color');
    setFamilies(familiesOfCategory(id));
    if (!allowsVenuePresets(id)) setScope('show');
  };

  const toggle = (family: PresetFamily) => {
    const next = new Set(families);
    if (next.has(family)) next.delete(family);
    else next.add(family);
    setFamilies(next);
  };

  const parsed = number.trim() === '' ? null : Number(number);
  const numberOk =
    parsed === null || (Number.isInteger(parsed) && parsed >= 1 && parsed <= 999_999);
  const existing =
    parsed !== null && numberOk && !over
      ? (presets.data ?? []).find(
          (p) => p.category === cat && p.number === parsed && (scope === '' || p.scope === scope),
        )
      : undefined;
  const noSelection = source === 'selected' && selection.length === 0;
  const sourceReady = from.kind === 'live' || cue !== null;
  const valid = numberOk && families.size > 0 && !noSelection && sourceReady;
  const sourceText =
    from.kind === 'live'
      ? t('presets.fromLive')
      : from.kind === 'many'
        ? t('presets.fromMany', { count: from.count })
        : cue
          ? t('presets.fromCue', { number: cue.number, cuelist: cuelist.data?.name ?? '' })
          : t('presets.fromLoading');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid || busy) return;
    if (existing && !confirming) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await flushSelectionSync();
      const result = await run(presetRecordFromOutput, {
        category: cat,
        ...(cueTarget ? { cueId: cueTarget.cueId } : {}),
        source,
        ...(source === 'selected' ? { fixtureIds: [...selection] as never } : {}),
        families: FAMILY_ORDER.filter((f) => families.has(f)),
        ...(parsed !== null ? { number: parsed } : {}),
        ...(name.trim() !== '' ? { name: name.trim() } : {}),
        ...(scope !== '' ? { scope } : {}),
        merge,
        global,
        includeEffects: effectCount > 0 && includeEffects,
      });
      toast.push({
        kind: 'success',
        durationMs: BRIEF_TOAST_MS,
        message: t(result.created ? 'programmer.recordedPreset' : 'programmer.updatedPreset', {
          name: result.preset.name,
        }),
      });
      onClose();
    } catch (e) {
      setConfirming(false);
      setError(errorMessage(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={over ? t('presets.updateTitle', { name: over.name }) : t('presets.recordTitle')}
      description={t('presets.recordDescription')}
    >
      <form className={dialogStyles.form} onSubmit={(event) => void submit(event)}>
        <p className={styles.valueSource} data-source={from.kind}>
          {sourceText}
        </p>
        {confirming && existing ? (
          <div className={controls.errorBanner} role="alert">
            {t('programmer.confirmPreset', { name: existing.name, number: existing.number })}
          </div>
        ) : (
          <>
            <Field label={t('presets.recordSource')}>
              <div
                className={styles.choiceRow}
                role="radiogroup"
                aria-label={t('presets.recordSource')}
              >
                <label className={styles.radio}>
                  <input
                    type="radio"
                    name="preset-source"
                    checked={source === 'selected'}
                    onChange={() => setSource('selected')}
                  />
                  <span>{t('presets.sourceSelected', { count: selection.length })}</span>
                </label>
                <label className={styles.radio}>
                  <input
                    type="radio"
                    name="preset-source"
                    checked={source === 'all'}
                    onChange={() => setSource('all')}
                  />
                  <span>{t('presets.sourceAll')}</span>
                </label>
              </div>
            </Field>
            {noSelection ? (
              <p className={controls.hint} role="status">
                {t('presets.sourceNeedsSelection')}
              </p>
            ) : null}
            <Field
              label={t('presets.recordFamilies')}
              hint={t('presets.recordFamiliesHint')}
              error={families.size === 0 ? t('presets.familiesRequired') : undefined}
            >
              <div
                className={styles.choiceWrap}
                role="group"
                aria-label={t('presets.recordFamilies')}
              >
                {FAMILY_ORDER.map((family) => (
                  <label key={family} className={styles.radio}>
                    <input
                      type="checkbox"
                      name="preset-family"
                      value={family}
                      checked={families.has(family)}
                      onChange={() => toggle(family)}
                    />
                    <span>{t(`presets.family.${family}`)}</span>
                  </label>
                ))}
              </div>
            </Field>
            <Field label={t('programmer.presetCategory')}>
              <select
                className={controls.select}
                value={cat}
                disabled={over !== undefined}
                onChange={(event) => chooseCategory(event.target.value)}
              >
                {list.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field
              label={t('programmer.presetNumber')}
              hint={t('programmer.presetNumberHint')}
              error={numberOk ? undefined : t('presets.numberInvalid')}
            >
              <input
                className={controls.input}
                value={number}
                inputMode="numeric"
                placeholder={t('programmer.auto')}
                disabled={over !== undefined}
                onChange={(event) => setNumber(event.target.value)}
              />
            </Field>
            <Field label={t('programmer.presetName')}>
              <input
                className={controls.input}
                value={name}
                maxLength={200}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            {allowsVenuePresets(cat) ? (
              <Field label={t('programmer.presetScope')}>
                <select
                  className={controls.select}
                  value={scope}
                  disabled={over !== undefined}
                  onChange={(event) => setScope(event.target.value as '' | 'show' | 'venue')}
                >
                  <option value="">{t('programmer.scopeDefault')}</option>
                  <option value="show">{t('presets.scope.show')}</option>
                  <option value="venue">{t('presets.scope.venue')}</option>
                </select>
              </Field>
            ) : null}
            <label className={controls.checkbox}>
              <input
                type="checkbox"
                checked={global}
                onChange={(event) => setGlobal(event.target.checked)}
              />
              {t('programmer.presetGlobal')}
            </label>
            <label className={controls.checkbox}>
              <input
                type="checkbox"
                checked={merge}
                onChange={(event) => setMerge(event.target.checked)}
              />
              {t('programmer.presetMerge')}
            </label>
            {effectCount > 0 ? (
              <label className={controls.checkbox}>
                <input
                  type="checkbox"
                  checked={includeEffects}
                  onChange={(event) => setIncludeEffects(event.target.checked)}
                />
                {t(
                  from.kind === 'cue'
                    ? 'presets.includeCueEffects'
                    : 'programmer.presetIncludeEffects',
                  { count: effectCount },
                )}
              </label>
            ) : null}
            {from.kind !== 'many' ? (
              <p className={controls.hint}>
                {t(from.kind === 'cue' ? 'presets.recordCueNote' : 'presets.recordLiveNote')}
              </p>
            ) : null}
          </>
        )}
        {error ? (
          <div className={controls.errorBanner} role="alert">
            {error}
          </div>
        ) : null}
        <div className={dialogStyles.footer}>
          <Button size="touch" onClick={() => (confirming ? setConfirming(false) : onClose())}>
            {confirming ? t('common.back') : t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant={confirming ? 'danger' : 'primary'}
            type="submit"
            disabled={busy || !valid}
          >
            {confirming
              ? t('programmer.overwritePreset')
              : over
                ? t('presets.update')
                : t('programmer.recordPreset')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
