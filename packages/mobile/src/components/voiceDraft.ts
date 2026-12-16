/**
 * Voice draft joining and segment-anchored polish revision management.
 * Modeled after DeepSeek Harness (dsh / dsh-ears):
 * - Script-aware segment joining (CJK / full-width punctuation vs Latin spacing)
 * - Exact baseDraft + raw/polished segment snapshots (never naive String.replace)
 * - Safe tail-matching when earlier text was edited, auto-hiding when segment was overwritten
 */

const CJK_SCRIPT = '\\p{Script=Han}|\\p{Script=Hiragana}|\\p{Script=Katakana}|\\p{Script=Hangul}';
const FULL_WIDTH_PUNCTUATION =
  '[\\u3000-\\u303f\\u30fc\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65\\u2014\\u2026]';
const FULL_WIDTH_PUNCTUATION_HEAD = new RegExp(`^${FULL_WIDTH_PUNCTUATION}`, 'u');
const FULL_WIDTH_PUNCTUATION_TAIL = new RegExp(`${FULL_WIDTH_PUNCTUATION}$`, 'u');
const CJK_SCRIPT_HEAD = new RegExp(`^(?:${CJK_SCRIPT})`, 'u');
const CJK_SCRIPT_TAIL = new RegExp(`(?:${CJK_SCRIPT})$`, 'u');

export function joinSpacedSegments(current: string, next: string): string {
  const seg = next.trim();
  if (seg === '') return current;
  if (current === '') return seg;
  if (/\s$/.test(current) || /^\s/.test(next)) return current + seg;
  if (FULL_WIDTH_PUNCTUATION_TAIL.test(current) || FULL_WIDTH_PUNCTUATION_HEAD.test(seg)) {
    return current + seg;
  }
  if (CJK_SCRIPT_TAIL.test(current) && CJK_SCRIPT_HEAD.test(seg)) {
    return current + seg;
  }
  return `${current} ${seg}`;
}

export interface VoiceSegmentRevision {
  readonly id: number;
  readonly baseDraft: string;
  readonly rawSegment: string;
  readonly polishedSegment: string;
  readonly rawDraft: string;
  readonly polishedDraft: string;
  readonly state: 'polished' | 'raw';
}

export function createVoiceRevision(params: {
  id: number;
  baseDraft: string;
  rawSegment: string;
  polishedSegment: string;
}): VoiceSegmentRevision | null {
  const raw = params.rawSegment.trim();
  const polished = params.polishedSegment.trim();
  if (!raw || !polished || raw === polished) return null;
  const rawDraft = joinSpacedSegments(params.baseDraft, raw);
  const polishedDraft = joinSpacedSegments(params.baseDraft, polished);
  if (rawDraft === polishedDraft) return null;
  return {
    id: params.id,
    baseDraft: params.baseDraft,
    rawSegment: raw,
    polishedSegment: polished,
    rawDraft,
    polishedDraft,
    state: 'polished',
  };
}

export function canToggleVoiceRevision(currentDraft: string, rev: VoiceSegmentRevision | null): boolean {
  if (!rev || !currentDraft.trim()) return false;
  const expectedDraft = rev.state === 'polished' ? rev.polishedDraft : rev.rawDraft;
  if (currentDraft === expectedDraft) return true;
  const activeSeg = rev.state === 'polished' ? rev.polishedSegment : rev.rawSegment;
  return activeSeg.length > 0 && currentDraft.trimEnd().endsWith(activeSeg);
}

export function toggleVoiceRevision(
  currentDraft: string,
  rev: VoiceSegmentRevision
): { nextDraft: string; nextRevision: VoiceSegmentRevision } | null {
  const nextState: 'polished' | 'raw' = rev.state === 'polished' ? 'raw' : 'polished';
  const expectedDraft = rev.state === 'polished' ? rev.polishedDraft : rev.rawDraft;
  const targetDraft = nextState === 'raw' ? rev.rawDraft : rev.polishedDraft;

  if (currentDraft === expectedDraft) {
    return {
      nextDraft: targetDraft,
      nextRevision: { ...rev, state: nextState },
    };
  }

  // Fallback when user edited earlier text (e.g. Segment 1) while leaving Segment 2 intact at the tail
  const trimmedDraft = currentDraft.trimEnd();
  const fromSeg = rev.state === 'polished' ? rev.polishedSegment : rev.rawSegment;
  const toSeg = nextState === 'raw' ? rev.rawSegment : rev.polishedSegment;
  if (!fromSeg || !trimmedDraft.endsWith(fromSeg)) {
    return null;
  }

  const prefixRaw = trimmedDraft.slice(0, trimmedDraft.length - fromSeg.length);
  const nextDraft = joinSpacedSegments(prefixRaw.trimEnd(), toSeg);
  return {
    nextDraft,
    nextRevision: {
      ...rev,
      baseDraft: prefixRaw.trimEnd(),
      rawDraft: joinSpacedSegments(prefixRaw.trimEnd(), rev.rawSegment),
      polishedDraft: joinSpacedSegments(prefixRaw.trimEnd(), rev.polishedSegment),
      state: nextState,
    },
  };
}

/**
 * Guard modeled on dsh-ears shouldApplyPolishResult:
 * ensures background streaming polish never clobbers manual user edits.
 */
export function shouldApplyVoiceUpdate(currentDraft: string, expectedDraft: string, baseDraft: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  const cur = norm(currentDraft);
  if (cur === norm(expectedDraft)) return true;
  if (baseDraft !== '' && cur === norm(baseDraft)) return true;
  return false;
}
