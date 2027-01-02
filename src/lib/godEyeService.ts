import { supabase } from './supabase';

function requireClient() {
  if (!supabase) {
    throw new Error('Supabase 환경 변수가 설정되지 않았습니다.');
  }
  return supabase;
}

// ============================================================================
// Step 4-3: Zero-Trust Frontend Client & Pure Helpers for AI God's Eye
//   - STRICTLY invokes ONLY `get_my_god_eye_quota`, `get_my_recent_matches`
//     RPCs and the `analyze-god-eye` Edge Function.
//   - NEVER directly queries `match_hand_logs`, `match_god_eye_reports`, or
//     `god_eye_unlocks` tables from the client!
// ============================================================================

export type GodEyeCategoryCode =
  | 'BLUFF_SHOCK'
  | 'HERO_FOLD'
  | 'ICE_HEART_SNIPE'
  | 'ALLIN_CLASH'
  | 'COOLER_REVERSAL'
  | 'BIG_POT';

export type GodEyeReportStatus = 'generating' | 'ready' | 'fallback';
export type GodEyeAudioStatus = 'pending' | 'generating' | 'ready' | 'unavailable';
export type GodEyeFallbackReason = 'RATE_LIMITED' | 'TIMEOUT' | 'UNAVAILABLE';
export type GodEyeAnalyzeMode = 'open' | 'poll' | 'retry';

export interface GodEyeQuota {
  daily_free_limit: number;
  daily_free_used: number;
  daily_free_remaining: number;
  stored_tickets: number;
  next_reset_at: string;
}

export interface RecentMatchSummary {
  room_id: string;
  match_type: 'ranked' | 'friendly';
  finished_at: string;
  my_final_rank: number | null;
  total_players: number;
  my_lp_delta: number | null;
  valid_hand_count: number;
  is_unlocked: boolean;
  report_status: GodEyeReportStatus | null;
  can_open_god_eye: boolean;
}

export interface GodEyeMatchSummaryPlayer {
  seat: number;
  user_id?: string | null;
  nickname: string;
  is_bot: boolean;
  final_rank: number | null;
  lp_delta: number | null;
  starting_chips?: number | null;
  final_chips?: number | null;
  chip_delta?: number | null;
  /** Optional legacy/camelCase fallback fields for defensive client reads */
  lpDelta?: number | null;
  chipDelta?: number | null;
  startingChips?: number | null;
  finalChips?: number | null;
}

export interface GodEyeMatchSummary {
  room_id: string;
  match_type: 'ranked' | 'friendly';
  total_hands: number;
  valid_hands: number;
  biggest_pot_hand_no: number | null;
  focus_player?: { seat: number; nickname: string } | null;
  players: GodEyeMatchSummaryPlayer[];
}

export interface GodEyeHighlightHero {
  seat: number;
  nickname: string;
  is_bot: boolean;
  table_pos: string;
  hole_cards: string[];
  final_hand_name: string | null;
  chip_delta: number;
}

export interface GodEyeHighlightVillain {
  seat: number;
  nickname: string;
  is_bot: boolean;
  table_pos: string;
  hole_cards: string[];
  final_hand_name: string | null;
  folded_street: 'preflop' | 'flop' | 'turn' | 'river' | null;
}

export interface GodEyePeelTarget {
  seat: number;
  nickname: string;
  hole_cards: string[];
  final_hand_name: string | null;
  was_hidden_in_game: boolean;
  role_label: string;
}

export interface GodEyeKeyAction {
  street: 'preflop' | 'flop' | 'turn' | 'river';
  seat: number;
  nickname: string;
  action: 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'all_in';
  amount: number;
  pot_ratio_pct: number;
  is_all_in: boolean;
}

export interface GodEyeHighlightFact {
  highlight_id: string;
  is_bonus?: boolean;
  hand_no: number;
  category_code: GodEyeCategoryCode;
  drama_score: number;
  pot_size: number;
  big_blind: number;
  pot_in_bb: number;
  is_showdown: boolean;
  board_cards: string[];
  hero: GodEyeHighlightHero;
  villain: GodEyeHighlightVillain | null;
  peel_targets: GodEyePeelTarget[];
  key_actions: GodEyeKeyAction[];
  winners: Array<{ seat: number; nickname: string }>;
  ice_heart_snipe_seats: number[];
}

export interface GodEyeFactsJson {
  match_summary: GodEyeMatchSummary;
  highlights: GodEyeHighlightFact[];
}

export interface GodEyeAiHighlight {
  highlight_id: string;
  witty_title: string;
  spoiler_teaser: string;
  commentary: string;
  mvp_reaction: string;
}

export interface GodEyeAiJson {
  match_headline: string;
  match_one_liner: string;
  highlights: GodEyeAiHighlight[];
  is_fallback?: boolean;
  fallback_reason?: GodEyeFallbackReason;
}

export interface GodEyeAccessMeta {
  ok: boolean;
  status?: 'already_unlocked' | 'unlocked';
  charged?: boolean;
  source?: 'daily_free' | 'ticket';
  error?: string;
  valid_hand_count?: number;
  daily_free_limit?: number;
  daily_free_used?: number;
  daily_free_remaining?: number;
  stored_tickets?: number;
  next_reset_at?: string;
}

export interface GodEyeAnalyzeResponse {
  ok: boolean;
  status?: GodEyeReportStatus;
  facts_json?: GodEyeFactsJson;
  ai_json?: GodEyeAiJson | null;
  retry_count?: number;
  can_retry?: boolean;
  model_used?: string | null;
  audio_status?: GodEyeAudioStatus;
  audio_urls?: Record<string, string>;
  access?: GodEyeAccessMeta;
  error?: string;
  valid_hand_count?: number;
  daily_free_limit?: number;
  daily_free_used?: number;
  daily_free_remaining?: number;
  stored_tickets?: number;
  next_reset_at?: string;
  refunded?: boolean;
}

export const QUOTA_EXHAUSTED_TOAST =
  '오늘 무료 2회를 모두 썼어요! 00:00에 초기화되거나 랭크전 1위 우승으로 티켓을 얻을 수 있어요.';

export const INSUFFICIENT_HANDS_LABEL = '3핸드 이상 진행한 경기부터 복기할 수 있어요';

export const CARD_PEEL_REVEAL_THRESHOLD_PCT = 70;

function mapGodEyeRpcErrorKo(message?: string): string {
  const normalized = (message ?? '').toLowerCase();
  if (
    normalized.includes('permission denied') ||
    normalized.includes('42501') ||
    normalized.includes('auth_required')
  ) {
    return '닉네임을 설정하고 한 판 플레이하면 최근 전적이 기록됩니다.';
  }
  return message || '최근 전적을 불러오지 못했습니다.';
}

export async function fetchMyGodEyeQuota(): Promise<GodEyeQuota> {
  const client = requireClient();
  const { data: sessionData } = await client.auth.getSession();
  if (!sessionData.session?.user?.id) {
    return {
      daily_free_limit: 2,
      daily_free_used: 0,
      daily_free_remaining: 2,
      stored_tickets: 0,
      next_reset_at: '',
    };
  }

  const { data, error } = await client.rpc('get_my_god_eye_quota');
  if (error) {
    throw new Error(mapGodEyeRpcErrorKo(error.message));
  }

  const raw = (data ?? {}) as Partial<GodEyeQuota>;
  const limit = Number(raw.daily_free_limit ?? 2) || 2;
  const used = Math.max(0, Math.min(limit, Number(raw.daily_free_used ?? 0) || 0));
  const remaining = Math.max(0, Number(raw.daily_free_remaining ?? limit - used) || 0);
  const stored = Math.max(0, Number(raw.stored_tickets ?? 0) || 0);

  return {
    daily_free_limit: limit,
    daily_free_used: used,
    daily_free_remaining: remaining,
    stored_tickets: stored,
    next_reset_at: typeof raw.next_reset_at === 'string' ? raw.next_reset_at : '',
  };
}

export async function fetchMyRecentMatches(limit = 10): Promise<RecentMatchSummary[]> {
  const client = requireClient();
  const { data: sessionData } = await client.auth.getSession();
  if (!sessionData.session?.user?.id) {
    return [];
  }

  const safeLimit = Math.max(1, Math.min(10, Math.floor(limit)));
  const { data, error } = await client.rpc('get_my_recent_matches', {
    p_limit: safeLimit,
  });
  if (error) {
    throw new Error(mapGodEyeRpcErrorKo(error.message));
  }

  if (!Array.isArray(data)) return [];
  return (data as RecentMatchSummary[]).map((row) => ({
    room_id: String(row.room_id),
    match_type: row.match_type === 'ranked' ? 'ranked' : 'friendly',
    finished_at: String(row.finished_at ?? ''),
    my_final_rank: typeof row.my_final_rank === 'number' ? row.my_final_rank : null,
    total_players: Number(row.total_players ?? 0) || 0,
    my_lp_delta: typeof row.my_lp_delta === 'number' ? row.my_lp_delta : null,
    valid_hand_count: Math.max(0, Number(row.valid_hand_count ?? 0) || 0),
    is_unlocked: Boolean(row.is_unlocked),
    report_status:
      row.report_status === 'generating' ||
      row.report_status === 'ready' ||
      row.report_status === 'fallback'
        ? row.report_status
        : null,
    can_open_god_eye: Boolean(row.can_open_god_eye),
  }));
}

function normalizeClientAudioUrls(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof k === 'string' && k.length > 0 && typeof v === 'string' && v.length > 0) {
      out[k] = v;
    }
  }
  return out;
}

function normalizeClientAudioStatus(raw: unknown): GodEyeAudioStatus {
  if (raw === 'pending' || raw === 'generating' || raw === 'ready' || raw === 'unavailable') {
    return raw;
  }
  return 'unavailable';
}

export async function invokeAnalyzeGodEye(
  roomId: string,
  mode: GodEyeAnalyzeMode = 'open',
): Promise<GodEyeAnalyzeResponse> {
  const client = requireClient();
  const { data, error } = await client.functions.invoke('analyze-god-eye', {
    body: { room_id: roomId, mode },
  });

  if (error) {
    let httpStatus: number | undefined;
    let rawBody = '';
    let parsed: GodEyeAnalyzeResponse | null = null;

    try {
      const ctx = (error as { context?: Response }).context;
      if (ctx) {
        httpStatus = typeof ctx.status === 'number' ? ctx.status : undefined;
        if (typeof ctx.text === 'function') {
          rawBody = await ctx.text();
          if (rawBody) {
            try {
              const maybeObj = JSON.parse(rawBody) as GodEyeAnalyzeResponse;
              if (maybeObj && typeof maybeObj === 'object') {
                parsed = maybeObj;
              }
            } catch {
              // Non-JSON response body (e.g. gateway error text)
            }
          }
        } else if (typeof ctx.json === 'function') {
          const maybeObj = (await ctx.json()) as GodEyeAnalyzeResponse;
          if (maybeObj && typeof maybeObj === 'object') {
            parsed = maybeObj;
            rawBody = JSON.stringify(maybeObj);
          }
        }
      }
    } catch {
      // Ignore secondary body-read errors
    }

    console.error('[godEyeService] analyze-god-eye request failed:', {
      roomId,
      mode,
      httpStatus,
      errorMessage: error.message,
      responseBody: rawBody || parsed,
    });

    if (parsed) {
      return {
        ...parsed,
        ok: false,
      };
    }

    return {
      ok: false,
      error: error.message || 'ANALYZE_REQUEST_FAILED',
    };
  }

  if (!data || typeof data !== 'object') {
    console.error('[godEyeService] analyze-god-eye returned empty payload:', {
      roomId,
      mode,
      data,
    });
    return { ok: false, error: 'EMPTY_RESPONSE' };
  }

  const response = data as GodEyeAnalyzeResponse;
  return {
    ...response,
    audio_status: normalizeClientAudioStatus(response.audio_status),
    audio_urls: normalizeClientAudioUrls(response.audio_urls),
  };
}

// ============================================================================
// Pure Presentation & UX State Helpers (Unit-Testable)
// ============================================================================

export function extractQuotaPatchFromResponse(
  res: GodEyeAnalyzeResponse,
): Partial<GodEyeQuota> | null {
  const src = res.access ?? res;
  if (
    typeof src.daily_free_remaining !== 'number' &&
    typeof src.stored_tickets !== 'number'
  ) {
    return null;
  }

  const patch: Partial<GodEyeQuota> = {};
  if (typeof src.daily_free_limit === 'number') patch.daily_free_limit = src.daily_free_limit;
  if (typeof src.daily_free_used === 'number') patch.daily_free_used = src.daily_free_used;
  if (typeof src.daily_free_remaining === 'number') {
    patch.daily_free_remaining = src.daily_free_remaining;
  }
  if (typeof src.stored_tickets === 'number') patch.stored_tickets = src.stored_tickets;
  if (typeof src.next_reset_at === 'string') patch.next_reset_at = src.next_reset_at;
  return patch;
}

export interface GodEyeCategoryVisual {
  label: string;
  shortLabel: string;
  pillClass: string;
  accentTextClass: string;
}

export function getGodEyeCategoryMeta(code: GodEyeCategoryCode): GodEyeCategoryVisual {
  switch (code) {
    case 'BLUFF_SHOCK':
      return {
        label: '블러프 쇼크',
        shortLabel: '블러프',
        pillClass: 'bg-fuchsia-500/20 border-fuchsia-400/55 text-fuchsia-200',
        accentTextClass: 'text-fuchsia-300',
      };
    case 'HERO_FOLD':
      return {
        label: '히어로 폴드',
        shortLabel: '히어로 폴드',
        pillClass: 'bg-indigo-500/20 border-indigo-400/55 text-indigo-200',
        accentTextClass: 'text-indigo-300',
      };
    case 'ICE_HEART_SNIPE':
      return {
        label: '얼음심장 저격',
        shortLabel: '얼음심장',
        pillClass: 'bg-cyan-500/20 border-cyan-300/60 text-cyan-200',
        accentTextClass: 'text-cyan-300',
      };
    case 'ALLIN_CLASH':
      return {
        label: '올인 빅매치',
        shortLabel: '올인 승부',
        pillClass: 'bg-rose-500/20 border-rose-400/55 text-rose-200',
        accentTextClass: 'text-rose-300',
      };
    case 'COOLER_REVERSAL':
      return {
        label: '리버 대역전',
        shortLabel: '대역전',
        pillClass: 'bg-amber-500/20 border-amber-400/60 text-amber-200',
        accentTextClass: 'text-amber-300',
      };
    case 'BIG_POT':
    default:
      return {
        label: '빅팟 승부',
        shortLabel: '빅팟',
        pillClass: 'bg-emerald-500/20 border-emerald-400/55 text-emerald-200',
        accentTextClass: 'text-emerald-300',
      };
  }
}

export function formatRelativeTimeKo(isoTimestamp: string, nowMs = Date.now()): string {
  const ts = Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return '방금 전';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}분 전`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}시간 전`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}일 전`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatStreetBadgeKo(street: GodEyeKeyAction['street']): string {
  switch (street) {
    case 'preflop':
      return '프리플랍';
    case 'flop':
      return '플랍';
    case 'turn':
      return '턴';
    case 'river':
      return '리버';
  }
}

export function formatKeyActionLabelKo(act: GodEyeKeyAction): string {
  switch (act.action) {
    case 'all_in':
      return `올인 ${act.amount.toLocaleString()}`;
    case 'bet':
      return `벳 ${act.amount.toLocaleString()}`;
    case 'raise':
      return `레이즈 ${act.amount.toLocaleString()}`;
    case 'call':
      return act.is_all_in ? `올인 콜 ${act.amount.toLocaleString()}` : `콜 ${act.amount.toLocaleString()}`;
    case 'check':
      return '체크';
    case 'fold':
      return '폴드';
  }
}

export interface GodEyeEntryStateInput {
  isUnlocked: boolean;
  canOpen: boolean;
  validHandCount: number | null;
  quota: GodEyeQuota | null;
  fallbackTickets?: number;
}

export interface GodEyeEntryState {
  statusKind: 'unlocked' | 'insufficient_hands' | 'daily_free' | 'ticket' | 'exhausted';
  badgeLabel: string;
  disabled: boolean;
  showExhaustedToastOnClick: boolean;
}

/**
 * Pure resolver for God's Eye entry button state across both Match Result screen and Lobby Recent Matches modal.
 * Strictly prioritizes: Already Unlocked (free) -> Valid Hands (<3) -> Daily Free (2/2) -> Stored Tickets -> Exhausted.
 */
export function resolveGodEyeEntryState(input: GodEyeEntryStateInput): GodEyeEntryState {
  if (input.isUnlocked) {
    return {
      statusKind: 'unlocked',
      badgeLabel: '다시 보기 (무료)',
      disabled: false,
      showExhaustedToastOnClick: false,
    };
  }

  if (!input.canOpen || (input.validHandCount !== null && input.validHandCount < 3)) {
    return {
      statusKind: 'insufficient_hands',
      badgeLabel: INSUFFICIENT_HANDS_LABEL,
      disabled: true,
      showExhaustedToastOnClick: false,
    };
  }

  const dailyLimit = input.quota?.daily_free_limit ?? 2;
  const dailyRemaining = input.quota?.daily_free_remaining ?? 2;
  const storedTickets = input.quota?.stored_tickets ?? Math.max(0, input.fallbackTickets ?? 0);

  if (dailyRemaining > 0) {
    return {
      statusKind: 'daily_free',
      badgeLabel: `오늘 무료 ${dailyRemaining}/${dailyLimit} 사용`,
      disabled: false,
      showExhaustedToastOnClick: false,
    };
  }

  if (storedTickets > 0) {
    return {
      statusKind: 'ticket',
      badgeLabel: `우승 티켓 1장 사용 (보유 ${storedTickets}장)`,
      disabled: false,
      showExhaustedToastOnClick: false,
    };
  }

  return {
    statusKind: 'exhausted',
    badgeLabel: '오늘 무료 소진 · 00:00 초기화',
    disabled: false,
    showExhaustedToastOnClick: true,
  };
}

/**
 * Maps drag delta (px) on a card peel area to a weighted 0..100 peel progress percentage.
 * Uses ~162px full-peel travel and non-linear early resistance so the reveal feels tactile
 * and crosses the 70% reveal threshold around ~125px of intentional drag.
 */
export function computeCardPeelProgressPct(
  deltaX: number,
  deltaY: number,
  travelSpanPx = 162,
): number {
  const span = Math.max(120, travelSpanPx);
  const dist = Math.hypot(deltaX, deltaY);
  if (dist <= 0) return 0;
  const raw = Math.max(0, Math.min(1, dist / span));
  return Math.max(0, Math.min(100, Math.round(Math.pow(raw, 1.35) * 100)));
}

// ============================================================================
// Step 4-4.1: Unified Card-Peel Session Key & Visibility Helpers
//   - Single modal-session key format: `${highlightId}:${seat}:${cardIndex}`
//   - Clearly distinguishes why a card group is open (`내 패` / `쇼다운 공개`) vs
//     peelable (`🔒 비공개 패 · 쪼이기` -> `🔓 공개됨`)
// ============================================================================

export type CardPeelBadgeKind = 'my_hand' | 'showdown' | 'hidden_locked' | 'hidden_revealed';

export function makeCardPeelKey(highlightId: string, seat: number, cardIndex: number): string {
  return `${highlightId}:${seat}:${cardIndex}`;
}

function normalizeNicknameForMatch(name: string | null | undefined): string {
  const trimmed = (name ?? '').trim();
  if (!trimmed) return '';
  return Array.from(trimmed).slice(0, 12).join('');
}

export function isPeelTargetMyHand(
  target: Pick<GodEyePeelTarget, 'seat' | 'nickname'>,
  mySeat?: number | null,
  myNickname?: string | null,
): boolean {
  if (typeof mySeat === 'number') {
    return target.seat === mySeat;
  }
  const normalizedMe = normalizeNicknameForMatch(myNickname);
  if (!normalizedMe) return false;
  return normalizeNicknameForMatch(target.nickname) === normalizedMe;
}

export function requiresPeelForTarget(
  target: Pick<GodEyePeelTarget, 'seat' | 'nickname' | 'was_hidden_in_game'>,
  mySeat?: number | null,
  myNickname?: string | null,
): boolean {
  return Boolean(target.was_hidden_in_game) && !isPeelTargetMyHand(target, mySeat, myNickname);
}

export function isPeelTargetRevealed(
  highlightId: string,
  target: Pick<GodEyePeelTarget, 'seat' | 'nickname' | 'was_hidden_in_game' | 'hole_cards'>,
  revealedCardKeys: ReadonlySet<string>,
  mySeat?: number | null,
  myNickname?: string | null,
): boolean {
  if (!requiresPeelForTarget(target, mySeat, myNickname)) {
    return true;
  }
  const cards = Array.isArray(target.hole_cards) ? target.hole_cards : [];
  if (cards.length === 0) return true;
  return cards.every((_, cardIdx) =>
    revealedCardKeys.has(makeCardPeelKey(highlightId, target.seat, cardIdx)),
  );
}

export function resolveCardPeelBadgeKind(
  highlightId: string,
  target: Pick<GodEyePeelTarget, 'seat' | 'nickname' | 'was_hidden_in_game' | 'hole_cards'>,
  revealedCardKeys: ReadonlySet<string>,
  mySeat?: number | null,
  myNickname?: string | null,
): CardPeelBadgeKind {
  const isMe = isPeelTargetMyHand(target, mySeat, myNickname);
  if (!requiresPeelForTarget(target, mySeat, myNickname)) {
    return isMe ? 'my_hand' : 'showdown';
  }
  return isPeelTargetRevealed(highlightId, target, revealedCardKeys, mySeat, myNickname)
    ? 'hidden_revealed'
    : 'hidden_locked';
}

export function mapGodEyeErrorKo(errorCode?: string): string {
  switch (errorCode) {
    case 'QUOTA_EXHAUSTED':
      return QUOTA_EXHAUSTED_TOAST;
    case 'INSUFFICIENT_HANDS':
      return INSUFFICIENT_HANDS_LABEL;
    case 'ROOM_NOT_FINISHED':
      return '경기가 완전히 종료된 뒤 복기할 수 있어요.';
    case 'NOT_PARTICIPANT':
    case 'FORBIDDEN':
      return '직접 참가한 경기의 리포트만 열람할 수 있어요.';
    case 'RETRY_LIMIT_REACHED':
      return '무료 재시도 횟수(3회)를 모두 사용했어요. 속보 요약으로 확인해 주세요.';
    case 'UNAUTHORIZED':
      return '로그인 세션이 만료됐어요. 새로고침 후 다시 시도해 주세요.';
    default:
      return '리포트를 불러오는 중 문제가 발생했어요. 잠시 후 다시 시도해 주세요.';
  }
}
