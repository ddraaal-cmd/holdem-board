import type {
  GodEyeAiJson,
  GodEyeFactsJson,
  GodEyeMatchSummaryPlayer,
  GodEyeReportStatus,
} from './godEyeService';

// ============================================================================
// Client-Side AI God's Eye Display Text Safety Net, Instant Flash Summary,
// Two-Section Deep Report State Machine & Text-Hash Audio Cache Keys
//   - Mirrors `supabase/functions/analyze-god-eye/textProcessing.ts`
//   - Keeps `displayText` nicknames (`ㅇㅇ#5235`) 100% untouched while fixing
//     Korean batchim particle errors (`베팅로` -> `베팅으로`) even on legacy rows
//   - Generates collision-free `roomId + highlightId + textHash` audio cache keys
// ============================================================================

export const DEEP_REPORT_WAIT_TIMEOUT_MS = 30_000;
export const DEEP_REPORT_LOADING_INTERVAL_MS = 3_500;
export const DEEP_REPORT_LOADING_MESSAGES = [
  '핸드 흐름을 복기하는 중...',
  '결정적 승부처를 분석하는 중...',
  'AI 심판이 중계 멘트를 정리하는 중...',
  '최종 리포트를 다듬는 중...',
] as const;

export type DeepReportViewState = 'loading' | 'ready' | 'hidden';

const POKER_BATCHIM_RO_REGEX =
  /(베팅|올인|턴|프리플랍|플랍|팟|칩|스택|블러핑|쇼다운|액션|포지션|포켓|버튼|판돈|압박|쓰리벳|씨벳|언더더건)로(?=$|[\s,.!?…"'”’)])(?!\s*님)/g;

/**
 * Post-processing safety net for Korean batchim particles (`베팅로` -> `베팅으로`)
 * applied to UI `displayText` without altering player nicknames (`ㅇㅇ#5235`).
 */
export function fixPokerBatchimParticles(text: string): string {
  if (!text || typeof text !== 'string') return '';
  return text.replace(POKER_BATCHIM_RO_REGEX, '$1으로');
}

export function formatGodEyeDisplayText(rawText: string): string {
  if (!rawText || typeof rawText !== 'string') return '';
  return fixPokerBatchimParticles(rawText);
}

/**
 * Deterministic 64-bit (dual 32-bit FNV-1a) hex hash matching the server-side
 * `hashGodEyeText` implementation byte-for-byte.
 */
export function hashGodEyeText(text: string): string {
  const normalized = (text ?? '').replace(/\s+/g, ' ').trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const part2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${part1}${part2}`;
}

/**
 * Builds a canonical text signature for the currently displayed highlight
 * (`witty_title` + `commentary`) so any text difference produces a distinct hash.
 */
export function buildHighlightTextSignature(
  highlight: { witty_title?: string | null; commentary?: string | null } | null | undefined,
): string {
  if (!highlight) return '';
  const title = formatGodEyeDisplayText(highlight.witty_title ?? '').trim();
  const commentary = formatGodEyeDisplayText(highlight.commentary ?? '').trim();
  if (!title && !commentary) return '';
  return `${title}\n${commentary}`;
}

/**
 * Builds the composite audio cache key (`${roomId}:${highlightId}:${textHash}`).
 * Guarantees that switching hands/replays or retrying commentary NEVER hits an
 * audio entry belonging to a different commentary text.
 */
export function makeGodEyeAudioCacheKey(
  roomId: string | null | undefined,
  highlightId: string | null | undefined,
  spokenOrDisplayText: string | null | undefined,
): string | null {
  const safeRoom = (roomId ?? '').trim();
  const safeSlot = (highlightId ?? '').trim();
  const safeText = (spokenOrDisplayText ?? '').trim();
  if (!safeRoom || !safeSlot || !safeText) return null;
  return `${safeRoom}:${safeSlot}:${hashGodEyeText(safeText)}`;
}

/**
 * Resolves the visibility/phase of the bottom AI deep commentary section:
 * - `'ready'`:   Real AI report completed (`status === 'ready'`, non-fallback `ai_json` present)
 * - `'loading'`: Background AI report still generating within the 30s wait window
 * - `'hidden'`:  Final failure (`status === 'fallback'`, 30s wait timeout, or API/network error)
 *                -> hides the bottom section silently so only the top flash summary remains
 */
export function resolveDeepReportViewState(input: {
  status: GodEyeReportStatus | null | undefined;
  ai: GodEyeAiJson | null | undefined;
  hasActiveAiHighlight: boolean;
  timedOut: boolean;
  failed: boolean;
}): DeepReportViewState {
  if (input.status === 'ready' && input.ai && !input.ai.is_fallback && input.hasActiveAiHighlight) {
    return 'ready';
  }
  if (input.status === 'generating' && !input.timedOut && !input.failed) {
    return 'loading';
  }
  return 'hidden';
}

export interface GodEyeViewerIdentity {
  myUserId?: string | null;
  mySeat?: number | null;
  myNickname?: string | null;
}

export interface MatchSummaryScoreDelta {
  value: number;
  label: string;
  tone: 'positive' | 'negative' | 'neutral';
}

export interface InstantMatchFlashSummary {
  headline: string;
  oneLiner: string;
  mySeat: number | null;
  myRank: number | null;
}

function toFiniteNumber(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function normalizeNicknameForViewerMatch(name: string | null | undefined): string {
  const trimmed = (name ?? '').trim();
  if (!trimmed) return '';
  return Array.from(trimmed).slice(0, 12).join('');
}

/**
 * Resolves the currently logged-in viewer's row inside `facts.match_summary.players`.
 * Strictly returns `null` for spectators, logged-out viewers, or non-participants so
 * the summary cleanly falls back to the 1st-place winner broadcast tone.
 */
export function findMyMatchSummaryPlayer(
  facts: GodEyeFactsJson,
  identity?: GodEyeViewerIdentity | null,
): GodEyeMatchSummaryPlayer | null {
  const players = Array.isArray(facts.match_summary?.players) ? facts.match_summary.players : [];
  if (players.length === 0 || !identity) return null;

  const myUserId = identity.myUserId?.trim() || null;
  const mySeat = typeof identity.mySeat === 'number' ? identity.mySeat : null;
  const myNickname = normalizeNicknameForViewerMatch(identity.myNickname);

  if (!myUserId && mySeat === null && !myNickname) {
    return null;
  }

  // 1. Exact user_id match (highest authority; if any player carries user_id, never mismatch another user)
  const hasStoredUserIds = players.some((p) => !p.is_bot && Boolean(p.user_id));
  if (myUserId) {
    const byUserId = players.find((p) => !p.is_bot && p.user_id === myUserId) ?? null;
    if (byUserId) return byUserId;
    if (hasStoredUserIds && mySeat === null) {
      return null;
    }
  }

  // 2. Exact seat match (e.g. live FinalStandings screen)
  if (mySeat !== null) {
    const bySeat = players.find((p) => p.seat === mySeat) ?? null;
    if (bySeat) return bySeat;
  }

  // 3. Nickname match (prefers human rows first)
  if (myNickname) {
    const byHumanNick =
      players.find(
        (p) => !p.is_bot && normalizeNicknameForViewerMatch(p.nickname) === myNickname,
      ) ?? null;
    if (byHumanNick) return byHumanNick;
    const byAnyNick =
      players.find((p) => normalizeNicknameForViewerMatch(p.nickname) === myNickname) ?? null;
    if (byAnyNick) return byAnyNick;
  }

  // 4. Legacy report fallback (when `user_id` wasn't saved yet & user renamed nickname later):
  //    every `match_god_eye_reports` row is per-user keyed by `(room_id, user_id)` so `focus_player`
  //    identifies the authenticated owner's seat cleanly.
  if (myUserId && !hasStoredUserIds && facts.match_summary.focus_player) {
    const focusSeat = facts.match_summary.focus_player.seat;
    const byFocus = players.find((p) => !p.is_bot && p.seat === focusSeat) ?? null;
    if (byFocus) return byFocus;
  }

  return null;
}

/**
 * Formats mode-specific score delta for a standings row with full legacy safety:
 * - Ranked:   `lp_delta` -> `+24 LP`, `-15 LP`, `0 LP`
 * - Friendly: `chip_delta` (or `final_chips - starting_chips`) -> `+1,200`, `-500`, `0`
 * - Missing/legacy/NaN values -> returns `null` (silently omitted, zero NaN/crash)
 */
export function formatMatchSummaryScoreDelta(
  player: GodEyeMatchSummaryPlayer,
  matchType: 'ranked' | 'friendly',
): MatchSummaryScoreDelta | null {
  if (matchType === 'ranked') {
    const rawLp = toFiniteNumber(player.lp_delta) ?? toFiniteNumber(player.lpDelta);
    if (rawLp === null) return null;
    const rounded = Math.round(rawLp);
    return {
      value: rounded,
      label:
        rounded > 0
          ? `+${rounded.toLocaleString()} LP`
          : rounded < 0
            ? `${rounded.toLocaleString()} LP`
            : '0 LP',
      tone: rounded > 0 ? 'positive' : rounded < 0 ? 'negative' : 'neutral',
    };
  }

  const explicitChipDelta =
    toFiniteNumber(player.chip_delta) ?? toFiniteNumber(player.chipDelta);
  let chipDelta = explicitChipDelta;

  if (chipDelta === null) {
    const start =
      toFiniteNumber(player.starting_chips) ?? toFiniteNumber(player.startingChips);
    const end =
      toFiniteNumber(player.final_chips) ?? toFiniteNumber(player.finalChips);
    if (start !== null && end !== null) {
      chipDelta = end - start;
    }
  }

  if (chipDelta === null) return null;
  const rounded = Math.round(chipDelta);
  return {
    value: rounded,
    label:
      rounded > 0
        ? `+${rounded.toLocaleString()}`
        : rounded < 0
          ? `${rounded.toLocaleString()}`
          : '0',
    tone: rounded > 0 ? 'positive' : rounded < 0 ? 'negative' : 'neutral',
  };
}

/**
 * Deterministic instant match header summary generated immediately from `facts_json`
 * at `t = 0ms` in a lively Korean broadcast caster tone, tailored to the logged-in
 * viewer's final rank (1st / 2nd / 3rd+ / spectator fallback).
 * Remains fixed at the top even after the bottom AI deep report arrives.
 */
export function buildInstantMatchFlashSummary(
  facts: GodEyeFactsJson,
  identity?: GodEyeViewerIdentity | null,
): InstantMatchFlashSummary {
  const players = Array.isArray(facts.match_summary?.players) ? facts.match_summary.players : [];
  const highlights = Array.isArray(facts.highlights) ? facts.highlights : [];
  const winner = players.find((p) => p.final_rank === 1) ?? null;
  const myPlayer = findMyMatchSummaryPlayer(facts, identity);
  const myRank = myPlayer?.final_rank ?? null;
  const matchLabel = facts.match_summary.match_type === 'ranked' ? '공식 랭크전' : '친선전';
  const validHands = Math.max(0, Number(facts.match_summary.valid_hands) || 0);
  const biggestPotHand = facts.match_summary.biggest_pot_hand_no;
  const biggestHighlight =
    (biggestPotHand ? highlights.find((h) => h.hand_no === biggestPotHand) : null) ??
    (highlights.length > 0
      ? highlights.reduce((max, cur) => (cur.pot_size > max.pot_size ? cur : max))
      : null);

  const biggestPotChips = biggestHighlight
    ? `${Math.round(biggestHighlight.pot_size).toLocaleString()}칩`
    : '';

  // 1) Logged-in viewer won 1st place
  if (myPlayer && myRank === 1) {
    const headline = `최종 우승 달성! 손에 땀 쥔 ${matchLabel} 명승부`;
    const oneLiner = biggestHighlight
      ? `치열한 ${validHands}핸드 접전 끝에 최종 우승을 차지했습니다! ${biggestPotChips}이 걸린 Hand #${biggestHighlight.hand_no} 승부가 결정적이었네요.`
      : `치열한 ${validHands}핸드 접전 끝에 최종 우승을 차지했습니다! 끝까지 집중력을 잃지 않은 완벽한 경기였네요.`;
    return {
      headline: formatGodEyeDisplayText(headline),
      oneLiner: formatGodEyeDisplayText(oneLiner),
      mySeat: myPlayer.seat,
      myRank: 1,
    };
  }

  // 2) Logged-in viewer finished 2nd place (runner-up)
  if (myPlayer && myRank === 2) {
    const headline = `아쉬운 준우승! 마지막까지 팽팽했던 명승부`;
    const hasDistinctWinner = Boolean(winner && winner.seat !== myPlayer.seat);
    const oneLiner = hasDistinctWinner
      ? `우승 문턱에서 아쉽게 2위로 마무리했습니다. ${winner!.nickname} 님과의 마지막 승부가 팽팽했던 명승부였습니다.`
      : biggestHighlight
        ? `우승 문턱에서 아쉽게 2위로 마무리했습니다. ${biggestPotChips}이 걸린 Hand #${biggestHighlight.hand_no} 흐름을 아래에서 복기해 보세요.`
        : `우승 문턱에서 아쉽게 2위로 마무리했습니다. 마지막까지 손에 땀을 쥔 팽팽한 명승부였습니다.`;
    return {
      headline: formatGodEyeDisplayText(headline),
      oneLiner: formatGodEyeDisplayText(oneLiner),
      mySeat: myPlayer.seat,
      myRank: 2,
    };
  }

  // 3) Logged-in viewer finished 3rd place or lower
  if (myPlayer && myRank !== null && myRank >= 3) {
    const headline = `최종 ${myRank}위 마무리 · ${matchLabel} 복기`;
    const oneLiner = biggestHighlight
      ? `최종 ${myRank}위로 경기를 마쳤습니다. 승부처였던 Hand #${biggestHighlight.hand_no}(${biggestPotChips}) 흐름을 아래에서 복기해 보세요.`
      : `최종 ${myRank}위로 경기를 마쳤습니다. 아래 명장면에서 결정적인 승부처 흐름을 복기해 보세요.`;
    return {
      headline: formatGodEyeDisplayText(headline),
      oneLiner: formatGodEyeDisplayText(oneLiner),
      mySeat: myPlayer.seat,
      myRank,
    };
  }

  // 4) Non-participant / spectator / unidentified viewer -> 1st-place winner broadcast fallback
  const biggestSentence = biggestHighlight
    ? ` 특히 ${biggestPotChips}이 걸린 Hand #${biggestHighlight.hand_no} 승부가 흐름을 가른 명승부였습니다.`
    : ' 아래 명장면에서 결정적인 순간을 확인해 보세요.';

  const headline = winner
    ? biggestHighlight
      ? `${winner.nickname} 님 우승! 손에 땀 쥔 명승부`
      : `${winner.nickname} 님이 접수한 ${matchLabel}`
    : `손에 땀 쥔 ${matchLabel} 명승부`;

  const oneLiner = winner
    ? `${winner.nickname} 님이 치열한 ${validHands}핸드 접전 끝에 최고의 자리에 앉았네요!${biggestSentence}`
    : `치열한 ${validHands}핸드 접전 끝에 뜨거웠던 한 판이 마무리됐네요!${biggestSentence}`;

  return {
    headline: formatGodEyeDisplayText(headline),
    oneLiner: formatGodEyeDisplayText(oneLiner),
    mySeat: myPlayer?.seat ?? null,
    myRank,
  };
}
