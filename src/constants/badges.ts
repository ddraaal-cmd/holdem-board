export type BadgeRarity = 'common' | 'rare' | 'epic' | 'legendary';

export type BadgeDisplayMode = 'milestone' | 'cumulative' | 'best_record' | 'weekly';

export type BadgeId =
  // Common (4)
  | 'first_ranked'
  | 'first_win'
  | 'games_20'
  | 'hand_full_house'
  // Rare (5)
  | 'bluff_master'
  | 'official_badbeat'
  | 'ice_heart'
  | 'allin_winner_10'
  | 'table_reaper'
  // Epic (7)
  | 'hero_call'
  | 'hero_fold'
  | 'phoenix'
  | 'win_streak_3'
  | 'seven_two_curse'
  | 'river_miracle'
  | 'hand_quads'
  // Legendary (2)
  | 'weekly_top_100'
  | 'royal_blood';

export interface BadgeTheme {
  accentColor: string;
  secondaryColor: string;
  tertiaryColor?: string;
  pillBg: string;
  pillBorder: string;
  pillText: string;
  glowColor: string;
  cardBg: string;
}

export interface BadgeDefinition {
  id: BadgeId;
  name: string;
  rarity: BadgeRarity;
  displayMode: BadgeDisplayMode;
  description: string;
  target: number;
  unitLabel: string;
  iconKey: string;
  theme: BadgeTheme;
  isWeekly?: boolean;
  /** True for the 8 skill badges gated by Top-Half cut (`finishRank <= ceil(totalPlayers / 2)`) */
  requiresTopHalf?: boolean;
}

export const RARITY_META: Record<
  BadgeRarity,
  {
    label: string;
    order: number;
    pillClass: string;
    cardGlowClass: string;
    accentTextClass: string;
    progressBarClass: string;
  }
> = {
  legendary: {
    label: '전설',
    order: 0,
    pillClass:
      'bg-gradient-to-r from-rose-500/25 via-amber-400/25 to-fuchsia-500/25 border-amber-300/70 text-amber-200',
    cardGlowClass:
      'bg-gradient-to-br from-rose-950/65 via-slate-900 to-amber-950/55 border-amber-400/70 shadow-lg shadow-rose-950/50',
    accentTextClass: 'text-amber-300',
    progressBarClass: 'bg-gradient-to-r from-rose-500 via-amber-400 to-fuchsia-400',
  },
  epic: {
    label: '영웅',
    order: 1,
    pillClass: 'bg-purple-500/20 border-purple-400/60 text-purple-200',
    cardGlowClass:
      'bg-gradient-to-br from-purple-950/60 via-slate-900 to-amber-950/35 border-purple-400/60 shadow-md shadow-purple-950/40',
    accentTextClass: 'text-purple-300',
    progressBarClass: 'bg-gradient-to-r from-purple-500 to-amber-400',
  },
  rare: {
    label: '희귀',
    order: 2,
    pillClass: 'bg-emerald-500/18 border-emerald-400/55 text-emerald-200',
    cardGlowClass:
      'bg-gradient-to-br from-emerald-950/55 via-slate-900 to-sky-950/40 border-emerald-400/55 shadow-md shadow-emerald-950/40',
    accentTextClass: 'text-emerald-300',
    progressBarClass: 'bg-gradient-to-r from-emerald-400 to-sky-400',
  },
  common: {
    label: '일반',
    order: 3,
    pillClass: 'bg-slate-700/70 border-slate-400/50 text-slate-200',
    cardGlowClass:
      'bg-gradient-to-br from-slate-800/85 via-slate-900 to-slate-950 border-slate-500/55 shadow-sm shadow-black/40',
    accentTextClass: 'text-slate-200',
    progressBarClass: 'bg-slate-300',
  },
};

export const OFFICIAL_BADGES: readonly BadgeDefinition[] = [
  // Legendary (2)
  {
    id: 'weekly_top_100',
    name: 'Top 100 랭커',
    rarity: 'legendary',
    displayMode: 'weekly',
    description: '주간 결산(월 00:00 KST) 10판 이상 · 1,100 LP 이상 상위 100명 진입 (7일간 장착)',
    target: 1,
    unitLabel: '회',
    iconKey: 'crown',
    isWeekly: true,
    theme: {
      accentColor: '#FDE047',
      secondaryColor: '#F8FAFC',
      pillBg: 'rgba(253, 224, 71, 0.16)',
      pillBorder: 'rgba(253, 224, 71, 0.68)',
      pillText: '#FEF9C3',
      glowColor: 'rgba(253, 224, 71, 0.34)',
      cardBg: 'linear-gradient(145deg, rgba(113, 63, 18, 0.42), rgba(15, 23, 42, 0.94))',
    },
  },
  {
    id: 'royal_blood',
    name: '로열 블러드',
    rarity: 'legendary',
    displayMode: 'cumulative',
    description: '공식 랭크 쇼다운에서 스트레이트 플러시 또는 로열 플러시로 승리',
    target: 1,
    unitLabel: '회',
    iconKey: 'sparkles',
    theme: {
      accentColor: '#F59E0B',
      secondaryColor: '#7C3AED',
      pillBg: 'rgba(124, 58, 237, 0.24)',
      pillBorder: 'rgba(245, 158, 11, 0.68)',
      pillText: '#FDE68A',
      glowColor: 'rgba(245, 158, 11, 0.34)',
      cardBg: 'linear-gradient(145deg, rgba(76, 29, 149, 0.48), rgba(15, 23, 42, 0.94))',
    },
  },
  // Epic (7)
  {
    id: 'hero_call',
    name: '히어로 콜',
    rarity: 'epic',
    displayMode: 'cumulative',
    description:
      '리버에서 원페어 이하로 팟 50% 이상 상대 베팅을 콜해 쇼다운 승리 누적 5회 · 순방(상위 50%) 시 반영',
    target: 5,
    unitLabel: '회',
    iconKey: 'eye',
    requiresTopHalf: true,
    theme: {
      accentColor: '#3B82F6',
      secondaryColor: '#E0F2FE',
      pillBg: 'rgba(59, 130, 246, 0.18)',
      pillBorder: 'rgba(59, 130, 246, 0.62)',
      pillText: '#DBEAFE',
      glowColor: 'rgba(59, 130, 246, 0.3)',
      cardBg: 'linear-gradient(145deg, rgba(30, 58, 138, 0.45), rgba(15, 23, 42, 0.94))',
    },
  },
  {
    id: 'hero_fold',
    name: '히어로 폴드',
    rarity: 'epic',
    displayMode: 'cumulative',
    description:
      '리버에서 투페어 이상으로 폴드했는데 상대 패가 실제로 더 강했던 순간 누적 5회 · 순방(상위 50%) 시 반영',
    target: 5,
    unitLabel: '회',
    iconKey: 'shield-check',
    requiresTopHalf: true,
    theme: {
      accentColor: '#2DD4BF',
      secondaryColor: '#CBD5E1',
      pillBg: 'rgba(45, 212, 191, 0.16)',
      pillBorder: 'rgba(45, 212, 191, 0.58)',
      pillText: '#CCFBF1',
      glowColor: 'rgba(45, 212, 191, 0.28)',
      cardBg: 'linear-gradient(145deg, rgba(17, 94, 89, 0.42), rgba(15, 23, 42, 0.94))',
    },
  },
  {
    id: 'phoenix',
    name: '불사조',
    rarity: 'epic',
    displayMode: 'cumulative',
    description: '보유 칩이 5 BB 이하로 떨어진 뒤 역전하여 해당 공식 랭크전 1위 우승',
    target: 1,
    unitLabel: '회',
    iconKey: 'flame',
    theme: {
      accentColor: '#FB923C',
      secondaryColor: '#FBBF24',
      pillBg: 'rgba(251, 146, 60, 0.18)',
      pillBorder: 'rgba(251, 146, 60, 0.62)',
      pillText: '#FFEDD5',
      glowColor: 'rgba(251, 146, 60, 0.32)',
      cardBg: 'linear-gradient(145deg, rgba(124, 45, 18, 0.46), rgba(15, 23, 42, 0.94))',
    },
  },
  {
    id: 'win_streak_3',
    name: '연승 가도',
    rarity: 'epic',
    displayMode: 'best_record',
    description: '공식 랭크전 3연속 1위 우승 (최고 연승 기록 표기)',
    target: 3,
    unitLabel: '연승',
    iconKey: 'zap',
    theme: {
      accentColor: '#F43F5E',
      secondaryColor: '#F59E0B',
      pillBg: 'rgba(244, 63, 94, 0.18)',
      pillBorder: 'rgba(244, 63, 94, 0.62)',
      pillText: '#FFE4E6',
      glowColor: 'rgba(244, 63, 94, 0.32)',
      cardBg: 'linear-gradient(145deg, rgba(136, 19, 55, 0.45), rgba(15, 23, 42, 0.94))',
    },
  },
  {
    id: 'seven_two_curse',
    name: '7-2의 저주',
    rarity: 'epic',
    displayMode: 'cumulative',
    description:
      '7-2 오프수딧으로 리버(보드 5장)까지 진행해 10 BB 이상 팟 획득 · 순방(상위 50%) 시 반영',
    target: 1,
    unitLabel: '회',
    iconKey: 'skull',
    requiresTopHalf: true,
    theme: {
      accentColor: '#10B981',
      secondaryColor: '#6D28D9',
      pillBg: 'rgba(16, 185, 129, 0.17)',
      pillBorder: 'rgba(16, 185, 129, 0.62)',
      pillText: '#A7F3D0',
      glowColor: 'rgba(16, 185, 129, 0.3)',
      cardBg: 'linear-gradient(145deg, rgba(76, 29, 149, 0.38), rgba(6, 78, 59, 0.42), rgba(15, 23, 42, 0.95))',
    },
  },
  {
    id: 'river_miracle',
    name: '리버의 축복',
    rarity: 'epic',
    displayMode: 'cumulative',
    description:
      '리버 전 올인 쇼다운에서 턴 시점 열세를 리버 1장으로 역전 승리 누적 5회 · 순방(상위 50%) 시 반영',
    target: 5,
    unitLabel: '회',
    iconKey: 'waves',
    requiresTopHalf: true,
    theme: {
      accentColor: '#22D3EE',
      secondaryColor: '#FDE68A',
      pillBg: 'rgba(34, 211, 238, 0.16)',
      pillBorder: 'rgba(34, 211, 238, 0.6)',
      pillText: '#CFFAFE',
      glowColor: 'rgba(34, 211, 238, 0.3)',
      cardBg: 'linear-gradient(145deg, rgba(22, 78, 99, 0.48), rgba(15, 23, 42, 0.94))',
    },
  },
  {
    id: 'hand_quads',
    name: '포카드 헌터',
    rarity: 'epic',
    displayMode: 'cumulative',
    description: '공식 랭크 쇼다운에서 포카드(Four of a Kind)로 승리 누적 3회',
    target: 3,
    unitLabel: '회',
    iconKey: 'diamond',
    theme: {
      accentColor: '#059669',
      secondaryColor: '#E2E8F0',
      pillBg: 'rgba(5, 150, 105, 0.18)',
      pillBorder: 'rgba(52, 211, 153, 0.58)',
      pillText: '#D1FAE5',
      glowColor: 'rgba(5, 150, 105, 0.3)',
      cardBg: 'linear-gradient(145deg, rgba(6, 78, 59, 0.48), rgba(15, 23, 42, 0.94))',
    },
  },
  // Rare (5)
  {
    id: 'bluff_master',
    name: '블러핑 장인',
    rarity: 'rare',
    displayMode: 'cumulative',
    description:
      '턴/리버에서 원페어 이하로 베팅·레이즈해 더 강한 패의 상대를 전원 폴드시킴 누적 10회 · 순방(상위 50%) 시 반영',
    target: 10,
    unitLabel: '회',
    iconKey: 'ghost',
    requiresTopHalf: true,
    theme: {
      accentColor: '#A855F7',
      secondaryColor: '#BEF264',
      tertiaryColor: '#EC4899',
      pillBg: 'rgba(168, 85, 247, 0.2)',
      pillBorder: 'rgba(190, 242, 100, 0.65)',
      pillText: '#ECFCCB',
      glowColor: 'rgba(168, 85, 247, 0.38)',
      cardBg: 'linear-gradient(145deg, rgba(88, 28, 135, 0.54), rgba(15, 23, 42, 0.94))',
    },
  },
  {
    id: 'official_badbeat',
    name: '공식 억까',
    rarity: 'rare',
    displayMode: 'cumulative',
    description: '리버 전 올인 쇼다운에서 턴 시점 앞서 있다가 리버 1장으로 역전패 누적 5회',
    target: 5,
    unitLabel: '회',
    iconKey: 'heart-crack',
    theme: {
      accentColor: '#FACC15',
      secondaryColor: '#64748B',
      pillBg: 'rgba(250, 204, 21, 0.16)',
      pillBorder: 'rgba(250, 204, 21, 0.58)',
      pillText: '#FEF08A',
      glowColor: 'rgba(250, 204, 21, 0.28)',
      cardBg: 'linear-gradient(145deg, rgba(71, 85, 105, 0.42), rgba(15, 23, 42, 0.95))',
    },
  },
  {
    id: 'ice_heart',
    name: '얼음 심장',
    rarity: 'rare',
    displayMode: 'cumulative',
    description: '프리플랍 3연속 폴드 후, 바로 다음 참여 핸드에서 승리 (공식 랭크전 순방 시 인정)',
    target: 1,
    unitLabel: '회',
    iconKey: 'snowflake',
    requiresTopHalf: true,
    theme: {
      accentColor: '#67E8F9',
      secondaryColor: '#0284C7',
      pillBg: 'rgba(103, 232, 249, 0.16)',
      pillBorder: 'rgba(103, 232, 249, 0.58)',
      pillText: '#CFFAFE',
      glowColor: 'rgba(103, 232, 249, 0.28)',
      cardBg: 'linear-gradient(145deg, rgba(12, 74, 110, 0.48), rgba(15, 23, 42, 0.94))',
    },
  },
  {
    id: 'allin_winner_10',
    name: '올인 승부사',
    rarity: 'rare',
    displayMode: 'cumulative',
    description: '올인 쇼다운 누적 10회 승리 · 순방(상위 50%) 시 반영',
    target: 10,
    unitLabel: '회',
    iconKey: 'swords',
    requiresTopHalf: true,
    theme: {
      accentColor: '#EF4444',
      secondaryColor: '#F97316',
      pillBg: 'rgba(239, 68, 68, 0.18)',
      pillBorder: 'rgba(249, 115, 22, 0.62)',
      pillText: '#FECACA',
      glowColor: 'rgba(239, 68, 68, 0.32)',
      cardBg: 'linear-gradient(145deg, rgba(127, 29, 29, 0.48), rgba(15, 23, 42, 0.94))',
    },
  },
  {
    id: 'table_reaper',
    name: '테이블 학살자',
    rarity: 'rare',
    displayMode: 'cumulative',
    description:
      '한 공식 랭크 매치에서 상대 3명 이상 직접 탈락(버스트)시킴 · 순방(상위 50%) 시 반영',
    target: 1,
    unitLabel: '회',
    iconKey: 'target',
    requiresTopHalf: true,
    theme: {
      accentColor: '#E11D48',
      secondaryColor: '#334155',
      tertiaryColor: '#CBD5E1',
      pillBg: 'rgba(225, 29, 72, 0.19)',
      pillBorder: 'rgba(225, 29, 72, 0.64)',
      pillText: '#FECDD3',
      glowColor: 'rgba(225, 29, 72, 0.34)',
      cardBg: 'linear-gradient(145deg, rgba(136, 19, 55, 0.48), rgba(15, 23, 42, 0.95))',
    },
  },
  // Common (4)
  {
    id: 'first_ranked',
    name: '아레나 입문자',
    rarity: 'common',
    displayMode: 'milestone',
    description: '공식 랭크전 첫 판 완주 (기권·자리비움 제외)',
    target: 1,
    unitLabel: '판',
    iconKey: 'shield',
    theme: {
      accentColor: '#60A5FA',
      secondaryColor: '#94A3B8',
      pillBg: 'rgba(96, 165, 250, 0.16)',
      pillBorder: 'rgba(96, 165, 250, 0.54)',
      pillText: '#DBEAFE',
      glowColor: 'rgba(96, 165, 250, 0.25)',
      cardBg: 'linear-gradient(145deg, rgba(30, 58, 138, 0.36), rgba(15, 23, 42, 0.94))',
    },
  },
  {
    id: 'first_win',
    name: '첫 트로피',
    rarity: 'common',
    displayMode: 'milestone',
    description: '공식 랭크전 첫 1위 우승',
    target: 1,
    unitLabel: '승',
    iconKey: 'trophy',
    theme: {
      accentColor: '#FBBF24',
      secondaryColor: '#F59E0B',
      pillBg: 'rgba(251, 191, 36, 0.16)',
      pillBorder: 'rgba(251, 191, 36, 0.58)',
      pillText: '#FEF3C7',
      glowColor: 'rgba(251, 191, 36, 0.28)',
      cardBg: 'linear-gradient(145deg, rgba(120, 53, 15, 0.42), rgba(15, 23, 42, 0.94))',
    },
  },
  {
    id: 'games_20',
    name: '테이블 단골',
    rarity: 'common',
    displayMode: 'cumulative',
    description: '공식 랭크전 누적 20판 완주',
    target: 20,
    unitLabel: '판',
    iconKey: 'award',
    theme: {
      accentColor: '#16A34A',
      secondaryColor: '#EAB308',
      pillBg: 'rgba(22, 163, 74, 0.17)',
      pillBorder: 'rgba(74, 222, 128, 0.54)',
      pillText: '#DCFCE7',
      glowColor: 'rgba(22, 163, 74, 0.28)',
      cardBg: 'linear-gradient(145deg, rgba(20, 83, 45, 0.45), rgba(15, 23, 42, 0.94))',
    },
  },
  {
    id: 'hand_full_house',
    name: '풀하우스 장인',
    rarity: 'common',
    displayMode: 'cumulative',
    description: '공식 랭크 쇼다운에서 풀하우스 이상 족보로 승리',
    target: 1,
    unitLabel: '회',
    iconKey: 'layers',
    theme: {
      accentColor: '#D97706',
      secondaryColor: '#FCD34D',
      pillBg: 'rgba(217, 119, 6, 0.17)',
      pillBorder: 'rgba(252, 211, 77, 0.56)',
      pillText: '#FEF3C7',
      glowColor: 'rgba(217, 119, 6, 0.28)',
      cardBg: 'linear-gradient(145deg, rgba(120, 53, 15, 0.42), rgba(15, 23, 42, 0.94))',
    },
  },
] as const;

export const BADGE_BY_ID: Readonly<Record<string, BadgeDefinition>> = Object.fromEntries(
  OFFICIAL_BADGES.map((b) => [b.id, b]),
);

/**
 * Top-Half cut helper matching server SQL `finish_rank <= ceil(total_players / 2.0)`:
 * 6p -> <= 3, 4p -> <= 2, 2p -> 1.
 */
export function isTopHalfFinish(finishRank: number, totalPlayers: number): boolean {
  if (!Number.isFinite(finishRank) || !Number.isFinite(totalPlayers)) return false;
  if (finishRank < 1 || totalPlayers < 1) return false;
  return finishRank <= Math.ceil(totalPlayers / 2);
}

export type TierKey = 'ten' | 'jack' | 'queen' | 'king' | 'ace' | 'royal';

export interface TierInfo {
  key: TierKey;
  rankSymbol: string;
  shortName: string;
  title: string;
  subtitle: string;
  minLp: number;
  maxLp: number | null;
  rangeLabel: string;
  note?: string;
  barFillClass: string;
}

/**
 * Single Source of Truth for all Trump Card Tier emblems, guide modal rows, and promotion gauge.
 */
export const TIER_BANDS: readonly TierInfo[] = [
  {
    key: 'ten',
    rankSymbol: '10',
    shortName: '10',
    title: '10 티어',
    subtitle: '다크 슬레이트',
    minLp: 0,
    maxLp: 949,
    rangeLabel: '800 ~ 949 LP',
    note: '최소 800 LP 바닥 보호',
    barFillClass: 'bg-gradient-to-r from-slate-500 to-slate-300',
  },
  {
    key: 'jack',
    rankSymbol: 'J',
    shortName: 'J',
    title: 'J 티어',
    subtitle: '브론즈 메탈',
    minLp: 950,
    maxLp: 1099,
    rangeLabel: '950 ~ 1,099 LP',
    note: '시작 1,000 LP 기본',
    barFillClass: 'bg-gradient-to-r from-amber-700 via-orange-500 to-amber-300',
  },
  {
    key: 'queen',
    rankSymbol: 'Q',
    shortName: 'Q',
    title: 'Q 티어',
    subtitle: '실버 글로우',
    minLp: 1100,
    maxLp: 1249,
    rangeLabel: '1,100 ~ 1,249 LP',
    note: '주간 Top 100 최소 조건',
    barFillClass: 'bg-gradient-to-r from-slate-300 via-sky-200 to-white',
  },
  {
    key: 'king',
    rankSymbol: 'K',
    shortName: 'K',
    title: 'K 티어',
    subtitle: '샴페인 골드',
    minLp: 1250,
    maxLp: 1399,
    rangeLabel: '1,250 ~ 1,399 LP',
    barFillClass: 'bg-gradient-to-r from-amber-500 via-yellow-400 to-amber-200',
  },
  {
    key: 'ace',
    rankSymbol: 'A',
    shortName: 'A',
    title: 'A 티어',
    subtitle: '크림슨 루비',
    minLp: 1400,
    maxLp: 1599,
    rangeLabel: '1,400 ~ 1,599 LP',
    barFillClass: 'bg-gradient-to-r from-rose-600 via-rose-400 to-pink-300',
  },
  {
    key: 'royal',
    rankSymbol: '♛',
    shortName: '♛ Royal',
    title: 'Royal 티어',
    subtitle: '골드 프리즘',
    minLp: 1600,
    maxLp: null,
    rangeLabel: '1,600 LP 이상',
    barFillClass: 'bg-gradient-to-r from-amber-400 via-fuchsia-400 to-sky-400',
  },
] as const;

export function getTierFromLp(lp: number): TierInfo {
  const safeLp = Number.isFinite(lp) ? Math.max(0, Math.floor(lp)) : 1000;
  for (let i = TIER_BANDS.length - 1; i >= 0; i--) {
    if (safeLp >= TIER_BANDS[i].minLp) {
      return TIER_BANDS[i];
    }
  }
  return TIER_BANDS[0];
}

export interface TierProgressInfo {
  safeLp: number;
  currentTier: TierInfo;
  nextTier: TierInfo | null;
  lpToNext: number;
  progressPercent: number;
  isMaxTier: boolean;
  label: string;
}

export function getTierProgress(lp: number): TierProgressInfo {
  const safeLp = Number.isFinite(lp) ? Math.max(0, Math.floor(lp)) : 1000;
  const currentTier = getTierFromLp(safeLp);
  const currentIndex = TIER_BANDS.findIndex((t) => t.key === currentTier.key);
  const nextTier = currentIndex >= 0 && currentIndex < TIER_BANDS.length - 1
    ? TIER_BANDS[currentIndex + 1]
    : null;

  if (!nextTier) {
    return {
      safeLp,
      currentTier,
      nextTier: null,
      lpToNext: 0,
      progressPercent: 100,
      isMaxTier: true,
      label: '최고 티어 달성 · ♛ Royal',
    };
  }

  const span = Math.max(1, nextTier.minLp - currentTier.minLp);
  const gained = Math.max(0, safeLp - currentTier.minLp);
  const lpToNext = Math.max(0, nextTier.minLp - safeLp);
  const progressPercent = Math.min(100, Math.max(0, Math.round((gained / span) * 100)));

  return {
    safeLp,
    currentTier,
    nextTier,
    lpToNext,
    progressPercent,
    isMaxTier: false,
    label: `다음 티어 ${nextTier.shortName} (${nextTier.minLp.toLocaleString()} LP)까지 ${lpToNext.toLocaleString()} LP`,
  };
}

export interface RankedStandingDisplay {
  text: string;
  isRanked: boolean;
  hasPercentile: boolean;
}

/**
 * Unified formatter for 1+-game overall standing & top percentile:
 * - 0 games: `랭크전 1판 완료 시 순위·상위 % 공개` (or custom zeroText)
 * - 1+ games & solo pool (total <= 1): `전체 1위` (suppresses awkward `상위 100.0%`)
 * - 1+ games & pool >= 2: `전체 42위 · 상위 18.4%`
 */
export function formatRankedStandingLabel(
  standing: {
    ranked_games_played: number;
    my_rank: number | null;
    total_ranked_players: number;
    top_percent: number | null;
  } | null | undefined,
  zeroText: string = '랭크전 1판 완료 시 순위·상위 % 공개',
): RankedStandingDisplay {
  if (!standing || standing.ranked_games_played < 1 || standing.my_rank === null) {
    return { text: zeroText, isRanked: false, hasPercentile: false };
  }

  const rankLabel = `전체 ${standing.my_rank.toLocaleString()}위`;
  if (standing.total_ranked_players <= 1 || standing.top_percent === null) {
    return { text: rankLabel, isRanked: true, hasPercentile: false };
  }

  return {
    text: `${rankLabel} · 상위 ${standing.top_percent.toFixed(1)}%`,
    isRanked: true,
    hasPercentile: true,
  };
}

export interface BadgeMetadata {
  count?: number;
  active?: boolean;
  week_label_short?: string;
  week_label_full?: string;
  rank?: number;
  expires_at?: string;
  best_rank?: number;
  best_week_label?: string;
  total_weeks?: number;
}

/** Backwards-compatible alias for BadgeMetadata */
export type WeeklyBadgeMetadata = BadgeMetadata;

export function isWeeklyBadgeActive(
  metadata: BadgeMetadata | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!metadata || metadata.active !== true) return false;
  if (!metadata.expires_at) return false;
  const expiresMs = new Date(metadata.expires_at).getTime();
  return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

export function formatUnlockedDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}.${m}.${day}`;
}

export function getBadgeCount(metadata: BadgeMetadata | null | undefined): number | null {
  const raw = metadata?.count;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  return null;
}

/**
 * Compact 1-line label for Table Seats, Hero Dock & Leaderboard rows:
 * - Cumulative (14): `블러핑 장인 · 24`, `공식 억까 · 19`, `테이블 단골 · 142판`
 * - Best record (`win_streak_3`): `연승 가도 · 5연승`
 * - Active weekly (`weekly_top_100`): `1월 2주 Top 100` (returns null if expired)
 * - Milestone (2): `아레나 입문자`, `첫 트로피` (no number)
 */
export function formatBadgeMiniLabel(
  badgeId: string | null | undefined,
  metadata?: BadgeMetadata | null,
  nowMs: number = Date.now(),
): string | null {
  if (!badgeId) return null;
  const def = BADGE_BY_ID[badgeId];
  if (!def) return null;

  if (def.displayMode === 'weekly') {
    if (!isWeeklyBadgeActive(metadata, nowMs)) return null;
    const shortWeek = metadata?.week_label_short?.trim();
    return shortWeek ? `${shortWeek} Top 100` : 'Top 100';
  }

  if (def.displayMode === 'milestone') {
    return def.name;
  }

  const count = getBadgeCount(metadata);
  if (count === null) return def.name;

  if (def.displayMode === 'best_record') {
    return `${def.name} · ${count.toLocaleString()}연승`;
  }

  if (def.id === 'games_20') {
    return `${def.name} · ${count.toLocaleString()}판`;
  }

  return `${def.name} · ${count.toLocaleString()}`;
}

/**
 * Detailed record string for the in-game PlayerBadgePopover:
 * - Cumulative: `누적 24회 달성 (최초 2027.01.14)` / `누적 142판 완주 (최초 2027.01.14)`
 * - Best record: `공식 랭크전 최고 5연속 1위 우승`
 * - Weekly Top 100: `2027년 1월 2주차 Top 100 (14위) · 총 N회 입상`
 * - Milestone: `2027.01.14 획득`
 */
export function formatBadgePopoverRecord(
  badgeId: string,
  metadata?: BadgeMetadata | null,
  unlockedAt?: string | null,
): string {
  const def = BADGE_BY_ID[badgeId];
  if (!def) return '';

  const dateText = formatUnlockedDate(unlockedAt);

  if (def.displayMode === 'weekly') {
    const weekFull = metadata?.week_label_full ?? '주간 결산';
    const rankPart = metadata?.rank ? ` (${metadata.rank}위)` : '';
    const totalWeeks =
      typeof metadata?.total_weeks === 'number' && metadata.total_weeks > 0
        ? metadata.total_weeks
        : 1;
    return `${weekFull} Top 100${rankPart} · 총 ${totalWeeks}회 입상`;
  }

  const count = getBadgeCount(metadata);

  if (def.displayMode === 'best_record') {
    const streak = count ?? def.target;
    return `공식 랭크전 최고 ${streak.toLocaleString()}연속 1위 우승`;
  }

  if (def.displayMode === 'cumulative') {
    const safeCount = count ?? def.target;
    const dateSuffix = dateText ? ` (최초 ${dateText})` : '';
    if (def.id === 'games_20') {
      return `누적 ${safeCount.toLocaleString()}판 완주${dateSuffix}`;
    }
    return `누적 ${safeCount.toLocaleString()}회 달성${dateSuffix}`;
  }

  return dateText ? `${dateText} 획득` : '달성 완료';
}

/**
 * Concise unlocked record chip for BadgeCollectionModal cards:
 * - Cumulative: `누적 24회` / `누적 142판`
 * - Best record: `최고 5연승`
 * - Milestone: `달성 완료`
 */
export function formatBadgeCollectionCount(
  badgeId: string,
  metadata?: BadgeMetadata | null,
  fallbackValue?: number,
): string {
  const def = BADGE_BY_ID[badgeId];
  if (!def || def.displayMode === 'milestone') return '달성 완료';

  const count = getBadgeCount(metadata) ?? (fallbackValue && fallbackValue > 0 ? fallbackValue : def.target);

  if (def.displayMode === 'best_record') {
    return `최고 ${count.toLocaleString()}연승`;
  }

  if (def.id === 'games_20') {
    return `누적 ${count.toLocaleString()}판`;
  }

  return `누적 ${count.toLocaleString()}회`;
}

export interface IceHeartSniperState {
  consecutivePreflopFolds: number;
  snipeCount: number;
}

export interface IceHeartHandOutcome {
  settlementType: 'fold_win' | 'showdown';
  communityCardCount: number;
  isFolded: boolean;
  /** True when the player voluntarily put chips in on their turn preflop (call/raise/all-in) */
  vpipPreflop?: boolean;
  /** True only when the player deliberately folded on preflop (excludes AFK/sit-out auto-folds) */
  foldedDeliberatelyPreflop: boolean;
  hasActed: boolean;
  wonPot: boolean;
}

/**
 * Pure mirror of the server-side `settle_online_hand` Ice Heart sniper state machine:
 * - Clean deliberate preflop fold (without prior preflop VPIP) -> `consecutivePreflopFolds += 1`
 * - BB Walk (preflop fold_win where sole survivor never acted) -> ignored (streak preserved, no credit)
 * - Raise/call then fold to 3-bet preflop OR forced/AFK preflop fold -> resets streak to 0
 * - Participated hand -> if prior streak >= 3 and `wonPot`, increments `snipeCount`; resets streak to 0
 */
export function advanceIceHeartSniperState(
  prev: IceHeartSniperState,
  hand: IceHeartHandOutcome,
): IceHeartSniperState {
  const isBbWalk =
    hand.settlementType === 'fold_win' &&
    hand.communityCardCount === 0 &&
    !hand.isFolded &&
    !hand.hasActed;

  if (hand.isFolded && !hand.vpipPreflop && hand.foldedDeliberatelyPreflop) {
    return {
      consecutivePreflopFolds: prev.consecutivePreflopFolds + 1,
      snipeCount: prev.snipeCount,
    };
  }

  if (isBbWalk) {
    return {
      consecutivePreflopFolds: prev.consecutivePreflopFolds,
      snipeCount: prev.snipeCount,
    };
  }

  if (hand.isFolded && hand.communityCardCount === 0) {
    return {
      consecutivePreflopFolds: 0,
      snipeCount: prev.snipeCount,
    };
  }

  return {
    consecutivePreflopFolds: 0,
    snipeCount: prev.consecutivePreflopFolds >= 3 && hand.wonPot ? prev.snipeCount + 1 : prev.snipeCount,
  };
}

export interface IceHeartStatusSnapshot {
  consecutive_preflop_folds: number;
  ice_heart_snipe_count: number;
  is_armed: boolean;
}

export type IceHeartHudTransitionEvent = 'none' | 'armed' | 'snipe_success' | 'disarmed_fade';

/**
 * Classifies UI feedback transitions for the personal '❄️ 저격 장전' HUD:
 * - Only active in Official Ranked playing rooms.
 * - Initial hydration (`prev === null`, e.g., mount / F5 reconnect) NEVER fires a false snipe toast.
 * - Any post-hydration increase in `ice_heart_snipe_count` (`next > prev`) returns `'snipe_success'`
 *   regardless of whether `prev.is_armed` was observed beforehand (prevents missed toasts on fast hands or 2nd snipes).
 * - BB Walk (`is_armed: true -> true`) returns `'none'` so the pill stays steady without flickering.
 * - `is_armed: false -> true` returns `'armed'` (triggers gentle one-shot pulse).
 * - `is_armed: true -> false` with unchanged `snipe_count` returns `'disarmed_fade'` (silent fade-out).
 */
export function resolveIceHeartHudTransition(
  prev: IceHeartStatusSnapshot | null,
  next: IceHeartStatusSnapshot | null,
  isOfficialRankedPlaying: boolean,
): IceHeartHudTransitionEvent {
  if (!isOfficialRankedPlaying || !next) return 'none';
  if (!prev) return 'none';

  if (next.ice_heart_snipe_count > prev.ice_heart_snipe_count) {
    return 'snipe_success';
  }

  if (!prev.is_armed && next.is_armed) {
    return 'armed';
  }

  if (
    prev.is_armed &&
    !next.is_armed &&
    next.ice_heart_snipe_count === prev.ice_heart_snipe_count
  ) {
    return 'disarmed_fade';
  }

  return 'none';
}

export interface WeeklyCountdownInfo {
  days: number;
  hours: number;
  minutes: number;
  label: string;
  nextSettlementAt: Date;
}

/**
 * Computes exact countdown until next Monday 00:00 KST (UTC+9).
 */
export function getNextWeeklySettlementCountdown(nowMs: number = Date.now()): WeeklyCountdownInfo {
  const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
  const kstDate = new Date(nowMs + KST_OFFSET_MS);
  const kstDay = kstDate.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const daysUntilNextMonday = kstDay === 1 ? 7 : (8 - kstDay) % 7 || 7;

  const nextMondayKstUtcMs =
    Date.UTC(
      kstDate.getUTCFullYear(),
      kstDate.getUTCMonth(),
      kstDate.getUTCDate() + daysUntilNextMonday,
      0,
      0,
      0,
      0,
    ) - KST_OFFSET_MS;

  const diffMs = Math.max(0, nextMondayKstUtcMs - nowMs);
  const totalMinutes = Math.floor(diffMs / (60 * 1000));
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  return {
    days,
    hours,
    minutes,
    label: `${days}일 ${String(hours).padStart(2, '0')}시간 ${String(minutes).padStart(2, '0')}분`,
    nextSettlementAt: new Date(nextMondayKstUtcMs),
  };
}

export interface PlayerBadgeParticipationFlags {
  is_bot?: boolean | null;
  is_forfeited?: boolean | null;
  is_sitting_out?: boolean | null;
  has_left?: boolean | null;
}

/**
 * Pure mirror of server SQL Step 4-8 (`settle_ranked_room_lp` & `settle_forfeited_ranked_player_lp`):
 * Returns true when this player themselves ended via forfeit or AFK (`is_forfeited`, `is_sitting_out`, `has_left`).
 */
export function isPlayerSelfForfeitOrAfk(
  player: PlayerBadgeParticipationFlags | null | undefined,
): boolean {
  if (!player) return false;
  return Boolean(player.is_forfeited || player.is_sitting_out || player.has_left);
}

/**
 * Returns true when a human player completed an official ranked match normally
 * (normal win, normal elimination even in 1~2 hands, or opponent-AFK forfeit win)
 * and is therefore eligible to unlock `'first_ranked'` ('아레나 입문자').
 */
export function isEligibleForFirstRankedBadge(
  player: PlayerBadgeParticipationFlags | null | undefined,
): boolean {
  if (!player || player.is_bot) return false;
  return !isPlayerSelfForfeitOrAfk(player);
}

/**
 * Defense-in-depth filter for result-screen newly unlocked badge notifications/cards:
 * keeps frontend display 100% consistent with server Step 4-8 by excluding `'first_ranked'`
 * whenever the player ended via self-forfeit or AFK.
 */
export function filterNewlyUnlockedBadgesForPlayer(
  badgeIds: readonly string[] | null | undefined,
  player: PlayerBadgeParticipationFlags | null | undefined,
): string[] {
  if (!badgeIds || badgeIds.length === 0) return [];
  if (isEligibleForFirstRankedBadge(player)) {
    return [...badgeIds];
  }
  return badgeIds.filter((id) => id !== 'first_ranked');
}

export interface BadgeProgressProfileFallback {
  games_played?: number | null;
  first_place_count?: number | null;
  current_win_streak?: number | null;
}

/**
 * Computes displayed badge progress value for BadgeCollectionModal cards.
 * Crucially, `'first_ranked'` NEVER falls back to `profile.games_played`, because forfeited/AFK
 * games still increment `games_played` (for Beginner Shield anti-abuse) without counting toward
 * `'아레나 입문자'`.
 */
export function getBadgeDisplayProgressValue(
  badgeId: string,
  params: {
    ownedBadgeIds: ReadonlySet<string>;
    progressMap: ReadonlyMap<string, number>;
    profile?: BadgeProgressProfileFallback | null;
  },
): number {
  const { ownedBadgeIds, progressMap, profile } = params;
  const serverProgress = Math.max(0, progressMap.get(badgeId) ?? 0);

  if (badgeId === 'first_ranked') {
    return ownedBadgeIds.has('first_ranked') ? 1 : Math.min(1, serverProgress);
  }
  if (badgeId === 'win_streak_3') {
    return Math.max(serverProgress, profile?.current_win_streak ?? 0);
  }
  if (badgeId === 'games_20') {
    return Math.max(serverProgress, profile?.games_played ?? 0);
  }
  if (badgeId === 'first_win') {
    return Math.min(1, Math.max(serverProgress, profile?.first_place_count ?? 0));
  }
  return serverProgress;
}
