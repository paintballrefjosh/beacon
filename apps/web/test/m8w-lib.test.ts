import { describe, expect, it } from 'vitest';
import {
  formatLength,
  noteCategories,
  previewName,
  previewNotes,
  previewPlan,
  sequenceNumbers,
} from '../src/lib/pco-mapping.js';
import {
  cuelistTime,
  formatOffset,
  maskTimecode,
  parseOffset,
  rateLabel,
  timecodeProblem,
} from '../src/lib/timecode.js';
import { sundayItems } from './m8w-helpers.js';

describe('maskTimecode', () => {
  it('adds the colons as digits are typed', () => {
    expect(maskTimecode('0')).toBe('0');
    expect(maskTimecode('000')).toBe('00:0');
    expect(maskTimecode('0001')).toBe('00:01');
    expect(maskTimecode('00010000')).toBe('00:01:00:00');
    expect(maskTimecode('0001000099')).toBe('00:01:00:00');
  });

  it('ignores other characters and re-masks a pasted timecode', () => {
    expect(maskTimecode('ab0c1')).toBe('01');
    expect(maskTimecode('01:02:03:04')).toBe('01:02:03:04');
  });

  it('keeps a typed ; before the frames (drop-frame) when no rate is chosen', () => {
    expect(maskTimecode('00:01:00;')).toBe('00:01:00;');
    expect(maskTimecode('00:01:00;02')).toBe('00:01:00;02');
    expect(maskTimecode('00010002')).toBe('00:01:00:02');
  });

  it('always uses ; at 29.97 and never at the other rates', () => {
    expect(maskTimecode('00010002', 29.97)).toBe('00:01:00;02');
    expect(maskTimecode('00:01:00;02', 25)).toBe('00:01:00:02');
    expect(maskTimecode('00:01:00;02', 30)).toBe('00:01:00:02');
  });

  it('keeps a separator typed after a finished pair', () => {
    expect(maskTimecode('00:')).toBe('00:');
    expect(maskTimecode('00:01:')).toBe('00:01:');
  });
});

describe('timecodeProblem', () => {
  it('accepts valid timecodes', () => {
    expect(timecodeProblem('00:01:30:00', 30)).toBeNull();
    expect(timecodeProblem('00:01:30:24', 25)).toBeNull();
    expect(timecodeProblem('00:01:00;02', 29.97)).toBeNull();
    expect(timecodeProblem('00:01:30:29')).toBeNull();
  });

  it('explains what is wrong', () => {
    expect(timecodeProblem('0001', 30)?.key).toBe('format');
    expect(timecodeProblem('24:00:00:00', 30)?.key).toBe('hours');
    expect(timecodeProblem('00:60:00:00', 30)?.key).toBe('minutes');
    expect(timecodeProblem('00:00:60:00', 30)?.key).toBe('seconds');
    expect(timecodeProblem('00:00:00:25', 25)).toEqual({ key: 'frames', params: { max: 24 } });
    expect(timecodeProblem('00:00:00:24', 24)).toEqual({ key: 'frames', params: { max: 23 } });
    expect(timecodeProblem('00:00:00;10', 30)).toEqual({
      key: 'dropFrameRate',
      params: { rate: '30' },
    });
  });

  it('knows the frames that do not exist in drop-frame', () => {
    // 00:01:00;00 and ;01 are skipped, but minute 10 keeps them.
    expect(timecodeProblem('00:01:00;00', 29.97)?.key).toBe('dropped');
    expect(timecodeProblem('00:01:00;01', 29.97)?.key).toBe('dropped');
    expect(timecodeProblem('00:10:00;00', 29.97)).toBeNull();
    expect(timecodeProblem('00:01:00;00')?.key).toBe('dropped');
  });
});

describe('offsets and the cuelist time', () => {
  it('parses frames and timecodes, with a sign', () => {
    expect(parseOffset('', 30)).toBe(0);
    expect(parseOffset('-108000', 30)).toBe(-108000);
    expect(parseOffset('-01:00:00:00', 30)).toBe(-108000);
    expect(parseOffset('+00:00:01:00', 25)).toBe(25);
    expect(parseOffset('00:00:01;00', 29.97)).toBe(30);
    expect(parseOffset('abc', 30)).toBeNull();
    expect(parseOffset('99999999', 30)).toBeNull();
    expect(parseOffset('00:00:00:99', 30)).toBeNull();
  });

  it('formats an offset as a timecode', () => {
    expect(formatOffset(0, 30)).toBe('0');
    expect(formatOffset(-108000, 30)).toBe('-01:00:00:00');
    expect(formatOffset(25, 25)).toBe('00:00:01:00');
  });

  it('applies rate and offset to a source position', () => {
    const source = { frames: 108000 + 45, rate: 30 as const }; // 01:00:01:15
    expect(cuelistTime(source, {})).toEqual({ label: '01:00:01:15', rate: 30 });
    expect(cuelistTime(source, { offsetFrames: -108000 })).toEqual({
      label: '00:00:01:15',
      rate: 30,
    });
    expect(cuelistTime({ frames: 50, rate: 25 }, { rate: 30 })?.label).toBe('00:00:02:00');
    expect(cuelistTime({ frames: null, rate: null }, {})).toBeNull();
  });

  it('labels the rates', () => {
    expect(rateLabel(29.97)).toBe('29.97 DF');
    expect(rateLabel(25)).toBe('25');
  });
});

describe('Planning Center import preview (mirrors the server mapping)', () => {
  const items = sundayItems();
  const defaults = {
    includeHeaders: true,
    includePrePost: true,
    notes: 'both' as const,
    songKey: false,
  };

  it('keeps every item with names, notes and numbers by default', () => {
    const preview = previewPlan(items, defaults, { start: 1, step: 1 });
    expect(preview.cues).toHaveLength(12);
    expect(preview.cues.map((c) => [c.number, c.name]).slice(0, 5)).toEqual([
      ['1', 'Pre-Service Countdown'],
      ['2', '— Welcome —'],
      ['3', 'Welcome & Announcements'],
      ['4', '— Worship —'],
      ['5', 'Amazing Grace'],
    ]);
    expect(preview.cues[0]?.notes).toBe(
      '5 minute countdown video\n\nLighting: House to half, stage warm wash',
    );
  });

  it('leaves out headers and pre/post items on request', () => {
    const preview = previewPlan(
      items,
      { ...defaults, includeHeaders: false, includePrePost: false },
      { start: 1, step: 1 },
    );
    expect(preview.skippedPrePost).toBe(2);
    expect(preview.skippedHeaders).toBe(3);
    expect(preview.cues).toHaveLength(7);
  });

  it('adds song keys, filters note categories and numbers by start and step', () => {
    const preview = previewPlan(
      items,
      { ...defaults, songKey: true, notes: 'notes', noteCategories: ['lighting'] },
      { start: 10, step: 0.5 },
    );
    const grace = preview.cues.find((c) => c.itemId === '9005');
    expect(grace?.name).toBe('Amazing Grace (G)');
    expect(grace?.notes).toBe('Lighting: Slow build to bridge');
    expect(preview.cues.find((c) => c.itemId === '9003')?.notes).toBeUndefined();
    expect(preview.cues.slice(0, 3).map((c) => c.number)).toEqual(['10', '10.5', '11']);
  });

  it('has helpers for names, notes, numbering, categories and lengths', () => {
    expect(previewName(items[1]!, false)).toBe('— Welcome —');
    expect(previewNotes(items[2]!, { notes: 'none' })).toBeUndefined();
    expect(sequenceNumbers(3, 1, 0.25)).toEqual(['1', '1.25', '1.5']);
    expect(noteCategories(items)).toEqual(['Audio', 'Lighting']);
    expect(formatLength(270)).toBe('4:30');
    expect(formatLength(3725)).toBe('1:02:05');
    expect(formatLength(0)).toBe('');
  });
});
