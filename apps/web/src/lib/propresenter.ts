import type {
  LearnTarget,
  ProPresenterConnectionView,
  ProPresenterAction,
  ProPresenterEvent,
  ProPresenterMatch,
  ProPresenterTrigger,
  ProPresenterTriggerDraft,
} from '@beacon/core';
import type { T } from '../i18n/index.js';
import type { LiveSlide } from '../state/propresenter-feed.js';
import { describeAction } from './surfaces.js';

// Pure helpers of the ProPresenter triggers UI: the editor form <-> trigger conversion, the
// plain-language summary of a rule and the explanation of why a rule failed.
//
// SLIDE NUMBERS: ProPresenter shows slides from 1, the API counts from 0. The UI always speaks
// in slide numbers ("slide 3"); the 0-based `index` only exists in the stored rule.

// ---- the editor form -----------------------------------------------------------------------

export type PresentationMode = 'any' | 'name' | 'contains' | 'uuid';
export type ActionKind = 'follow' | 'run';

/** Everything the rule editor edits, as the text the user typed. */
export interface RuleForm {
  name: string;
  /** `''` = any connection. */
  connectionId: string;
  event: ProPresenterEvent;
  presentationMode: PresentationMode;
  presentationName: string;
  presentationContains: string;
  presentationUuid: string;
  /** 1-based slide number as typed (`''` = any slide). */
  slideNumber: string;
  slideLabel: string;
  slideGroup: string;
  slideText: string;
  actionKind: ActionKind;
  cuelistNumber: string;
  offset: string;
  /** The "Run an action" choice; `null` while it is incomplete. */
  target: LearnTarget | null;
  continue: boolean;
  enabled: boolean;
}

/** The offset that makes slide 1 fire cue 1 (slides count from 0, cue numbers from 1). */
export const DEFAULT_OFFSET = 1;

export function emptyForm(): RuleForm {
  return {
    name: '',
    connectionId: '',
    event: 'slide',
    presentationMode: 'any',
    presentationName: '',
    presentationContains: '',
    presentationUuid: '',
    slideNumber: '',
    slideLabel: '',
    slideGroup: '',
    slideText: '',
    actionKind: 'follow',
    cuelistNumber: '',
    offset: String(DEFAULT_OFFSET),
    target: null,
    continue: false,
    enabled: true,
  };
}

/** The editor's starting point for an existing rule. */
export function formFromTrigger(trigger: ProPresenterTrigger): RuleForm {
  const form = emptyForm();
  form.name = trigger.name ?? '';
  form.connectionId = trigger.connectionId ?? '';
  form.event = trigger.match.event;
  form.continue = trigger.continue === true;
  form.enabled = trigger.enabled;
  const p = trigger.match.presentation;
  if (p?.uuid !== undefined) {
    form.presentationMode = 'uuid';
    form.presentationUuid = p.uuid;
  } else if (p?.nameEquals !== undefined) {
    form.presentationMode = 'name';
  } else if (p?.nameContains !== undefined) {
    form.presentationMode = 'contains';
  }
  form.presentationName = p?.nameEquals ?? '';
  form.presentationContains = p?.nameContains ?? '';
  // A rule written elsewhere (API, MCP) may combine fields; keep them all when editing.
  if (p?.uuid !== undefined && p.nameEquals !== undefined) form.presentationMode = 'name';
  const s = trigger.match.slide;
  form.slideNumber = s?.index === undefined ? '' : String(s.index + 1);
  form.slideLabel = s?.labelEquals ?? '';
  form.slideGroup = s?.groupEquals ?? '';
  form.slideText = s?.textContains ?? '';
  const action = trigger.action;
  if (action.kind === 'goCueByIndex') {
    form.actionKind = 'follow';
    form.cuelistNumber = String(action.cuelistNumber);
    form.offset = String(action.offset ?? 0);
  } else {
    form.actionKind = 'run';
    form.target = { command: action.command, args: action.args, behavior: 'trigger' };
  }
  return form;
}

export type FormProblem = 'required' | 'integer' | 'range' | 'tooLong';
export type FormErrors = Partial<
  Record<
    | 'presentationName'
    | 'presentationContains'
    | 'presentationUuid'
    | 'slideNumber'
    | 'slideLabel'
    | 'slideGroup'
    | 'slideText'
    | 'cuelistNumber'
    | 'offset'
    | 'target',
    FormProblem
  >
>;

export interface RuleFields {
  name: string | undefined;
  connectionId: string | undefined;
  match: ProPresenterMatch;
  action: ProPresenterAction;
  continue: boolean;
  enabled: boolean;
}

const MATCH_TEXT_MAX = 300;

function text(
  value: string,
  key: keyof FormErrors,
  errors: FormErrors,
  required: boolean,
): string | undefined {
  const trimmed = value.trim();
  if (trimmed === '') {
    if (required) errors[key] = 'required';
    return undefined;
  }
  if (trimmed.length > MATCH_TEXT_MAX) {
    errors[key] = 'tooLong';
    return undefined;
  }
  return trimmed;
}

function whole(
  value: string,
  key: keyof FormErrors,
  errors: FormErrors,
  min: number,
  max: number,
): number | undefined {
  const trimmed = value.trim();
  if (trimmed === '') {
    errors[key] = 'required';
    return undefined;
  }
  const number = Number(trimmed);
  if (!Number.isInteger(number)) {
    errors[key] = 'integer';
    return undefined;
  }
  if (number < min || number > max) {
    errors[key] = 'range';
    return undefined;
  }
  return number;
}

/** The rule the form describes, or what is wrong with it. */
export function ruleFromForm(
  form: RuleForm,
): { ok: true; rule: RuleFields } | { ok: false; errors: FormErrors } {
  const errors: FormErrors = {};

  const presentation: NonNullable<ProPresenterMatch['presentation']> = {};
  if (form.presentationMode === 'name') {
    const name = text(form.presentationName, 'presentationName', errors, true);
    if (name !== undefined) presentation.nameEquals = name;
  } else if (form.presentationMode === 'contains') {
    const part = text(form.presentationContains, 'presentationContains', errors, true);
    if (part !== undefined) presentation.nameContains = part;
  } else if (form.presentationMode === 'uuid') {
    const uuid = text(form.presentationUuid, 'presentationUuid', errors, true);
    if (uuid !== undefined) presentation.uuid = uuid;
  }

  const slide: NonNullable<ProPresenterMatch['slide']> = {};
  if (form.event === 'slide') {
    if (form.slideNumber.trim() !== '') {
      const number = whole(form.slideNumber, 'slideNumber', errors, 1, 100_001);
      if (number !== undefined) slide.index = number - 1;
    }
    const label = text(form.slideLabel, 'slideLabel', errors, false);
    if (label !== undefined) slide.labelEquals = label;
    const group = text(form.slideGroup, 'slideGroup', errors, false);
    if (group !== undefined) slide.groupEquals = group;
    const contains = text(form.slideText, 'slideText', errors, false);
    if (contains !== undefined) slide.textContains = contains;
  }

  let action: ProPresenterAction | undefined;
  if (form.actionKind === 'follow' && form.event === 'slide') {
    const cuelistNumber = whole(form.cuelistNumber, 'cuelistNumber', errors, 1, 999_999);
    const offset = whole(form.offset, 'offset', errors, -1000, 1000);
    if (cuelistNumber !== undefined && offset !== undefined) {
      action = { kind: 'goCueByIndex', cuelistNumber, offset };
    }
  } else if (form.actionKind === 'run') {
    if (form.target === null) errors.target = 'required';
    else action = { kind: 'command', command: form.target.command, args: form.target.args };
  } else {
    errors.target = 'required';
  }

  if (Object.keys(errors).length > 0 || !action) return { ok: false, errors };
  const match: ProPresenterMatch = { event: form.event };
  if (Object.keys(presentation).length > 0) match.presentation = presentation;
  if (Object.keys(slide).length > 0) match.slide = slide;
  const name = form.name.trim();
  return {
    ok: true,
    rule: {
      name: name === '' ? undefined : name,
      connectionId: form.connectionId === '' ? undefined : form.connectionId,
      match,
      action,
      continue: form.continue,
      enabled: form.enabled,
    },
  };
}

/** The `propresenterTrigger.create` input for a rule. */
export function createInput(rule: RuleFields): ProPresenterTriggerDraft {
  return {
    ...(rule.name !== undefined ? { name: rule.name } : {}),
    ...(rule.connectionId !== undefined
      ? { connectionId: rule.connectionId as ProPresenterTriggerDraft['connectionId'] }
      : {}),
    match: rule.match,
    action: rule.action,
    enabled: rule.enabled,
    ...(rule.continue ? { continue: true } : {}),
  };
}

/** The `propresenterTrigger.update` fields for a rule (cleared fields are sent as `null`). */
export function updateInput(rule: RuleFields): {
  name: string | null;
  connectionId: string | null;
  match: ProPresenterMatch;
  action: ProPresenterAction;
  enabled: boolean;
  continue: boolean | null;
} {
  return {
    name: rule.name ?? null,
    connectionId: rule.connectionId ?? null,
    match: rule.match,
    action: rule.action,
    enabled: rule.enabled,
    continue: rule.continue ? true : null,
  };
}

// ---- "slide 1 -> cue 1, slide 2 -> cue 2 ..." -----------------------------------------------

/** The cue number a slide (1-based number) fires, or `null` when it fires nothing (< 1). */
export function cueForSlide(slideNumber: number, offset: number): number | null {
  const cue = slideNumber - 1 + offset;
  return cue >= 1 ? cue : null;
}

/** The first few slide -> cue pairs for the preview line. */
export function offsetPreview(offset: number, count = 3): { slide: number; cue: number | null }[] {
  return Array.from({ length: count }, (_, i) => ({
    slide: i + 1,
    cue: cueForSlide(i + 1, offset),
  }));
}

// ---- plain language ------------------------------------------------------------------------

/** A piece of a sentence; `strong` pieces are the names and numbers a rule is about. */
export interface SummaryPart {
  text: string;
  strong: boolean;
}

/** Translated text with `**bold**` markers as parts. */
export function parseMarkup(markup: string): SummaryPart[] {
  return markup
    .split('**')
    .map((piece, i) => ({ text: piece, strong: i % 2 === 1 }))
    .filter((part) => part.text !== '');
}

const clean = (value: string): string => value.replaceAll('**', '');

/** What the summary needs to name things the rule only refers to by id or number. */
export interface SummaryNames {
  connection: (id: string) => string | undefined;
  cuelist: (number: number) => string | undefined;
  /** The name of a presentation the live connections currently know by uuid. */
  presentation: (uuid: string) => string | undefined;
}

function whenPresentation(t: T, match: ProPresenterMatch, names: SummaryNames): string {
  const p = match.presentation;
  const pieces: string[] = [];
  if (p?.nameEquals !== undefined) {
    pieces.push(t('propresenter.summary.presName', { name: clean(p.nameEquals) }));
  }
  if (p?.nameContains !== undefined) {
    pieces.push(t('propresenter.summary.presContains', { text: clean(p.nameContains) }));
  }
  if (p?.uuid !== undefined) {
    const known = names.presentation(p.uuid);
    pieces.push(
      known !== undefined && p.nameEquals === undefined
        ? t('propresenter.summary.presName', { name: clean(known) })
        : t('propresenter.summary.presUuid', { uuid: clean(p.uuid.slice(0, 8)) }),
    );
  }
  return pieces.length > 0
    ? pieces.join(t('propresenter.summary.and'))
    : t('propresenter.summary.anyPresentation');
}

function whenSlide(t: T, match: ProPresenterMatch): string {
  const s = match.slide;
  const head =
    s?.index !== undefined
      ? t('propresenter.summary.slideNumber', { n: s.index + 1 })
      : t('propresenter.summary.aSlide');
  const qualifiers: string[] = [];
  if (s?.groupEquals !== undefined) {
    qualifiers.push(t('propresenter.summary.slideIn', { group: clean(s.groupEquals) }));
  }
  if (s?.labelEquals !== undefined) {
    qualifiers.push(t('propresenter.summary.slideLabelled', { label: clean(s.labelEquals) }));
  }
  if (s?.textContains !== undefined) {
    qualifiers.push(t('propresenter.summary.slideContaining', { text: clean(s.textContains) }));
  }
  if (s?.index === undefined && qualifiers.length === 0) return t('propresenter.summary.anySlide');
  return qualifiers.length === 0 ? head : `${head} ${qualifiers.join(', ')}`;
}

function cuelistLabel(t: T, number: number | string | undefined, names: SummaryNames): string {
  if (typeof number === 'number') {
    const name = names.cuelist(number);
    if (name !== undefined) return clean(name);
    return t('propresenter.summary.cuelistN', { n: number });
  }
  return t('propresenter.summary.cuelistUnknown');
}

function actionSentence(t: T, action: ProPresenterAction, names: SummaryNames): string {
  if (action.kind === 'goCueByIndex') {
    const offset = action.offset ?? 0;
    const first = offsetPreview(offset, 2)
      .map((pair) =>
        pair.cue === null
          ? t('propresenter.preview.none', { slide: pair.slide })
          : t('propresenter.preview.pair', { slide: pair.slide, cue: pair.cue }),
      )
      .join(', ');
    return t('propresenter.summary.follow', {
      cuelist: cuelistLabel(t, action.cuelistNumber, names),
      preview: first,
    });
  }
  const list = action.args['cuelistNumber'];
  const cuelist = cuelistLabel(t, typeof list === 'number' ? list : undefined, names);
  switch (action.command) {
    case 'cuelist.go':
      return t('propresenter.summary.go', { cuelist });
    case 'cuelist.back':
      return t('propresenter.summary.back', { cuelist });
    case 'cuelist.release':
      return t('propresenter.summary.release', { cuelist });
    case 'cuelist.jump': {
      const cue = action.args['cueNumber'];
      return t('propresenter.summary.jump', {
        cue: typeof cue === 'string' || typeof cue === 'number' ? clean(String(cue)) : '?',
        cuelist,
      });
    }
    default:
      return t('propresenter.summary.other', {
        action: clean(describeAction(t, action.command, action.args)),
      });
  }
}

/**
 * A rule in a sentence: "When **Amazing Grace** goes to **slide 3** -> GO cue **4** in
 * **Worship**". Returned as parts so the names can be bold.
 */
export function summarizeTrigger(
  t: T,
  trigger: Pick<ProPresenterTrigger, 'match' | 'action' | 'connectionId'>,
  names: SummaryNames,
): SummaryPart[] {
  const { match } = trigger;
  const presentation = whenPresentation(t, match, names);
  const when =
    match.event === 'slide'
      ? t('propresenter.summary.whenSlide', { presentation, slide: whenSlide(t, match) })
      : t('propresenter.summary.whenPresentation', { presentation });
  const where =
    trigger.connectionId === undefined
      ? ''
      : t('propresenter.summary.onConnection', {
          connection: clean(
            names.connection(trigger.connectionId) ?? t('propresenter.summary.unknownConnection'),
          ),
        });
  return parseMarkup(
    `${when}${where}${t('propresenter.summary.then')}${actionSentence(t, trigger.action, names)}`,
  );
}

/** The summary as one plain string (labels, tests). */
export function summaryText(parts: readonly SummaryPart[]): string {
  return parts.map((part) => part.text).join('');
}

// ---- failures ------------------------------------------------------------------------------

/** Why a trigger's command failed, in words (the server reports the error code). */
export function firedErrorText(t: T, code: string): string {
  switch (code) {
    case 'SHOW_LOCKED':
      return t('propresenter.fired.error.SHOW_LOCKED');
    case 'FORBIDDEN':
      return t('propresenter.fired.error.FORBIDDEN');
    case 'NOT_FOUND':
      return t('propresenter.fired.error.NOT_FOUND');
    case 'VALIDATION':
      return t('propresenter.fired.error.VALIDATION');
    case 'CONFLICT':
      return t('propresenter.fired.error.CONFLICT');
    default:
      return t('propresenter.fired.error.other', { code });
  }
}

// ---- live position -------------------------------------------------------------------------

/** Where a connection is now: the event stream wins over the status the list was loaded with. */
export interface LivePosition {
  presentation: { uuid: string; name: string } | null;
  slideIndex: number | null;
  slide: LiveSlide['slide'] | undefined;
  /** When the last slide or presentation change arrived (ms since the epoch), if known. */
  lastEventAt: number | null;
}

export function livePosition(
  connection: Pick<ProPresenterConnectionView, 'status'>,
  live: LiveSlide | undefined,
): LivePosition {
  const { status } = connection;
  const reported = status.lastEventAt ? Date.parse(status.lastEventAt) : Number.NaN;
  const times = [Number.isNaN(reported) ? 0 : reported, live?.at ?? 0];
  const latest = Math.max(...times);
  return {
    presentation: live ? live.presentation : (status.presentation ?? null),
    slideIndex: live ? live.slideIndex : (status.slideIndex ?? null),
    slide: live?.slide,
    lastEventAt: latest > 0 ? latest : null,
  };
}
