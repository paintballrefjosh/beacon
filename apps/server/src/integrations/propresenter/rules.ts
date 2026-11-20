import type { ProPresenterEvent, ProPresenterTrigger } from '@beacon/core';
import type { PresentationRef, SlideInfo } from './protocol.js';

/** What just happened on a ProPresenter machine, as the rules see it. */
export interface RuleContext {
  connectionId: string;
  event: ProPresenterEvent;
  presentation: PresentationRef;
  /** Current slide index (event `slide`). */
  slideIndex: number | null;
  /** The slide's label/group/text, when the presentation's slides are known. */
  slide: SlideInfo | undefined;
}

const norm = (s: string): string => s.trim().toLowerCase();
const equals = (a: string, b: string): boolean => norm(a) === norm(b);
const contains = (haystack: string, needle: string): boolean =>
  norm(haystack).includes(norm(needle));

/** Does one trigger match the context? (Ignores `enabled` and `continue`.) */
export function triggerMatches(trigger: ProPresenterTrigger, ctx: RuleContext): boolean {
  if (trigger.connectionId !== undefined && trigger.connectionId !== ctx.connectionId) return false;
  const { match } = trigger;
  if (match.event !== ctx.event) return false;

  const p = match.presentation;
  if (p) {
    if (p.uuid !== undefined && p.uuid.trim() !== ctx.presentation.uuid) return false;
    if (p.nameEquals !== undefined && !equals(p.nameEquals, ctx.presentation.name)) return false;
    if (p.nameContains !== undefined && !contains(ctx.presentation.name, p.nameContains)) {
      return false;
    }
  }

  const s = match.slide;
  if (s) {
    if (s.index !== undefined && s.index !== ctx.slideIndex) return false;
    const needsSlide =
      s.labelEquals !== undefined || s.groupEquals !== undefined || s.textContains !== undefined;
    if (needsSlide) {
      // Without the presentation's slides there is nothing to compare: do not guess.
      if (!ctx.slide) return false;
      if (s.labelEquals !== undefined && !equals(s.labelEquals, ctx.slide.label)) return false;
      if (s.groupEquals !== undefined && !equals(s.groupEquals, ctx.slide.group)) return false;
      if (s.textContains !== undefined && !contains(ctx.slide.text, s.textContains)) return false;
    }
  }
  return true;
}

/**
 * The triggers to run for a context, in order. `triggers` must already be sorted by `order`.
 * Disabled rules are skipped. The first matching rule wins and ends the evaluation unless it
 * has `continue: true`.
 */
export function matchingTriggers(
  triggers: readonly ProPresenterTrigger[],
  ctx: RuleContext,
): ProPresenterTrigger[] {
  const hits: ProPresenterTrigger[] = [];
  for (const trigger of triggers) {
    if (!trigger.enabled || !triggerMatches(trigger, ctx)) continue;
    hits.push(trigger);
    if (!trigger.continue) break;
  }
  return hits;
}
