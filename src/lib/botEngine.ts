import { BADGE_BY_ID, type BadgeMetadata } from '../constants/badges';
import type { BotPersona, Player, RoomPlayerPublicMeta, Street } from '../types/game';

/** Tunable client mirror constants matching Step 3-6.1 server RPC */
export const RANKED_MATCHMAKING_MIN_BACKFILL_SECONDS = 15;
export const RANKED_MATCHMAKING_MAX_BACKFILL_SECONDS = 23;
export const RANKED_BOT_LP_MIN = 850;
export const RANKED_BOT_LP_CAP = 1420;
export const RANKED_BEGINNER_SHIELD_GAMES = 3;

export interface BotPersonaProfile {
  persona: BotPersona;
  preflopVpipTarget: number;
  flopCbetRate: number;
  bluffFrequency: number;
  supportsPushFoldShortStack: boolean;
  supportsCheckRaiseTrap: boolean;
  supportsPolarizedRiver: boolean;
  badgeEquipProbability: number;
}

export const BOT_PERSONA_PROFILES: Record<BotPersona, BotPersonaProfile> = {
  rookie: {
    persona: 'rookie',
    preflopVpipTarget: 0.45,
    flopCbetRate: 0.25,
    bluffFrequency: 0.03,
    supportsPushFoldShortStack: false,
    supportsCheckRaiseTrap: false,
    supportsPolarizedRiver: false,
    badgeEquipProbability: 0.45,
  },
  regular: {
    persona: 'regular',
    preflopVpipTarget: 0.30,
    flopCbetRate: 0.60,
    bluffFrequency: 0.08,
    supportsPushFoldShortStack: false,
    supportsCheckRaiseTrap: false,
    supportsPolarizedRiver: false,
    badgeEquipProbability: 0.70,
  },
  tag: {
    persona: 'tag',
    preflopVpipTarget: 0.23,
    flopCbetRate: 0.68,
    bluffFrequency: 0.10,
    supportsPushFoldShortStack: false,
    supportsCheckRaiseTrap: false,
    supportsPolarizedRiver: false,
    badgeEquipProbability: 0.80,
  },
  shark: {
    persona: 'shark',
    preflopVpipTarget: 0.27,
    flopCbetRate: 0.65,
    bluffFrequency: 0.18,
    supportsPushFoldShortStack: true,
    supportsCheckRaiseTrap: true,
    supportsPolarizedRiver: true,
    badgeEquipProbability: 0.90,
  },
};

/**
 * Clamps virtual ranked AI LP to [850, 1420] (1,420 LP hard brake).
 */
export function clampRankedBotLp(rawLp: number): number {
  return Math.max(RANKED_BOT_LP_MIN, Math.min(RANKED_BOT_LP_CAP, Math.round(rawLp)));
}

/**
 * Maps a ranked AI's virtual LP (and table human avg LP) to one of the 4 personas.
 * High-tier tables (humanAvgLp >= 1400) always deploy `shark` skill even under the 1,420 LP cap.
 */
export function resolveRankedBotPersona(botLp: number, humanAvgLp: number): BotPersona {
  if (humanAvgLp >= 1400 || botLp >= 1380) return 'shark';
  if (botLp >= 1250) return 'tag';
  if (botLp >= 1021) return 'regular';
  return 'rookie';
}

/**
 * Simplified 2-stage Korean status copy for ranked matchmaking:
 * - 0 ~ 8s:       "비슷한 티어의 테이블을 찾는 중..."
 * - 9s+:          "매칭 범위를 넓혀 테이블을 찾는 중..."
 * - Entering:     "테이블에 입장하는 중..."
 * Strictly prohibits any mention of AI / bots or countdown phrasing.
 */
export function getRankedQueueStageMessage(waitSeconds: number, isEntering = false): string {
  if (isEntering) return '테이블에 입장하는 중...';
  const sec = Math.max(0, Math.floor(waitSeconds));
  if (sec < 9) return '비슷한 티어의 테이블을 찾는 중...';
  return '매칭 범위를 넓혀 테이블을 찾는 중...';
}

/**
 * Deterministically orders eligible human executors for bot turn failover.
 * Priority:
 *   1. Active living humans (not bot, not eliminated, not left, not sitting out) by seat_index ASC
 *   2. Sitting-out living humans (not bot, not eliminated, not left) by seat_index ASC
 *   3. Eliminated human spectators still in room (not bot, not left) by seat_index ASC
 *
 * Returns the 0-based executor rank for `myUserId` (`0` = primary executor, `1+` = staggered failover),
 * or `-1` if `myUserId` is not an eligible human in this room.
 */
export function getBotExecutorRank(players: readonly Player[], myUserId: string | null): number {
  if (!myUserId) return -1;

  const sortBySeat = (list: Player[]) =>
    [...list].sort((a, b) => a.seat_index - b.seat_index);

  const tier1 = sortBySeat(
    players.filter(
      (p) => !p.is_bot && Boolean(p.user_id) && !p.is_eliminated && !p.has_left && !p.is_sitting_out,
    ),
  );
  const tier2 = sortBySeat(
    players.filter(
      (p) => !p.is_bot && Boolean(p.user_id) && !p.is_eliminated && !p.has_left && p.is_sitting_out,
    ),
  );
  const tier3 = sortBySeat(
    players.filter(
      (p) => !p.is_bot && Boolean(p.user_id) && p.is_eliminated && !p.has_left,
    ),
  );

  const ordered = [...tier1, ...tier2, ...tier3];
  return ordered.findIndex((p) => p.user_id === myUserId);
}

/**
 * Returns the primary deterministic human `user_id` responsible for triggering bot turns.
 */
export function selectBotExecutorUserId(players: readonly Player[]): string | null {
  const sortBySeat = (list: Player[]) =>
    [...list].sort((a, b) => a.seat_index - b.seat_index);

  const tier1 = sortBySeat(
    players.filter(
      (p) => !p.is_bot && Boolean(p.user_id) && !p.is_eliminated && !p.has_left && !p.is_sitting_out,
    ),
  );
  if (tier1.length > 0) return tier1[0].user_id;

  const tier2 = sortBySeat(
    players.filter(
      (p) => !p.is_bot && Boolean(p.user_id) && !p.is_eliminated && !p.has_left,
    ),
  );
  if (tier2.length > 0) return tier2[0].user_id;

  const tier3 = sortBySeat(
    players.filter((p) => !p.is_bot && Boolean(p.user_id) && !p.has_left),
  );
  return tier3[0]?.user_id ?? null;
}

export const BOT_ABSOLUTE_MIN_DELAY_MS = 1100;
export const BOT_BREATH_BUFFER_MIN_MS = 350;
export const BOT_BREATH_BUFFER_MAX_MS = 500;
export const BOT_POSTFLOP_MIN_DELAY_MS = 1800;
export const BOT_FAST_FOLD_THRESHOLD_MS = 1800;
export const BOT_CHAIN_BREAK_MIN_DELAY_MS = 1900;
export const BOT_PREFLOP_FAST_FOLD_PROB = 0.22;
export const BOT_FAILOVER_SECOND_HUMAN_OFFSET_MS = 1500;
export const BOT_FAILOVER_THIRD_PLUS_HUMAN_OFFSET_MS = 3000;

export interface HumanizedBotDelayInput {
  street: Street;
  facingBet: number;
  actorChips: number;
  pot: number;
  executorRank: number;
  /** True when preflop already has a raise / 3-bet above the big blind (forbids snap fold) */
  hasPreflopRaise?: boolean;
  /** True if another contender in this hand is already all-in */
  hasAllInOpponent?: boolean;
  /**
   * Observed duration (ms) of the immediately preceding AI bot's fold on this hand/street.
   * When `< 1800ms`, forces this AI to pause at least `1,900ms` to prevent rapid chain-folds.
   */
  previousBotFastFoldMs?: number | null;
  /** Remaining milliseconds until server `turn_deadline_at` (used as strict timeout safety cap) */
  remainingTurnMs?: number;
  /** Optional RNG for selecting duration inside the active rhythm band */
  rng?: () => number;
  /** Optional RNG for selecting fast-fold (<=25%) / tank (~15%) rhythm mode */
  rhythmRng?: () => number;
  /** Optional RNG for the 350~500ms animation/breath settle buffer */
  bufferRng?: () => number;
}

/**
 * Humanized poker thinking rhythm before calling `execute_bot_turn`:
 * - Breath / previous-animation settle buffer: 350 ~ 500ms included in every turn
 * - Absolute floor: NEVER below 1,100ms under any circumstance
 * - Preflop unopened/limped pot (no raise/3-bet & no prior fast fold):
 *   * Fast trash fold (<=25% prob, 22%):  1.2 ~ 1.9s (350~500ms buffer + 850~1400ms)
 *   * Marginal / standard hand (~78%):    2.0 ~ 3.6s (350~500ms buffer + 1650~3100ms)
 * - Preflop facing raise / 3-bet:         Snap fold FORBIDDEN -> 2.0 ~ 3.6s (or 3.8 ~ 5.5s jam tank)
 * - Postflop (Flop/Turn/River):           Board reading floor >= 1.8s
 *   * Flop / Turn standard:               1.8 ~ 3.3s
 *   * River standard:                     2.1 ~ 3.7s
 *   * Turn / River big bet or all-in (~15% tank): 3.8 ~ 5.5s
 * - Anti-chain fast fold: if previous AI folded in < 1.8s, enforces >= 1.9s delay.
 * Non-primary failover executors wait a staggered offset, and the final delay is clamped
 * safely below the remaining turn deadline while never dropping below 1,100ms.
 */
export function getHumanizedBotDelayMs(input: HumanizedBotDelayInput): number {
  const clamp01 = (v: number) => Math.max(0, Math.min(0.9999, v));
  const durationRand = clamp01((input.rng ?? Math.random)());
  const rhythmRand = clamp01((input.rhythmRng ?? Math.random)());
  const bufferRand = clamp01((input.bufferRng ?? input.rng ?? Math.random)());

  // Natural breath buffer (350~500ms) so previous player's chip/dealing animation completes first
  const breathBufferMs = Math.round(
    BOT_BREATH_BUFFER_MIN_MS +
      bufferRand * (BOT_BREATH_BUFFER_MAX_MS - BOT_BREATH_BUFFER_MIN_MS),
  );

  const prevBotWasFastFold =
    typeof input.previousBotFastFoldMs === 'number' &&
    Number.isFinite(input.previousBotFastFoldMs) &&
    input.previousBotFastFoldMs < BOT_FAST_FOLD_THRESHOLD_MS;

  const isFacingBigPostflopBetOrAllIn =
    (input.facingBet > 0 &&
      (input.facingBet >= input.actorChips * 0.35 ||
        (input.pot > 0 && input.facingBet >= input.pot * 0.4))) ||
    (Boolean(input.hasAllInOpponent) && input.facingBet > 0);

  const isFacingPreflopAllInOrJam =
    (input.facingBet > 0 && input.facingBet >= input.actorChips * 0.35) ||
    (Boolean(input.hasAllInOpponent) && input.facingBet > 0);

  const hasPreflopRaise = Boolean(input.hasPreflopRaise) || isFacingPreflopAllInOrJam;

  let thinkMinMs: number;
  let thinkMaxMs: number;

  if (
    ((input.street === 'turn' || input.street === 'river') && isFacingBigPostflopBetOrAllIn) ||
    (input.street === 'preflop' && isFacingPreflopAllInOrJam)
  ) {
    if (rhythmRand < 0.15) {
      // Serious tank (~15%): total 3,800 ~ 5,500ms
      thinkMinMs = 3450;
      thinkMaxMs = 5000;
    } else if (input.street === 'river') {
      // River decision: total 2,100 ~ 3,700ms
      thinkMinMs = 1750;
      thinkMaxMs = 3200;
    } else if (input.street === 'turn') {
      // Turn decision: total 1,800 ~ 3,300ms
      thinkMinMs = 1450;
      thinkMaxMs = 2800;
    } else {
      // Preflop facing jam/3-bet: total 2,000 ~ 3,600ms
      thinkMinMs = 1650;
      thinkMaxMs = 3100;
    }
  } else if (input.street === 'preflop') {
    if (!hasPreflopRaise && !prevBotWasFastFold && rhythmRand < BOT_PREFLOP_FAST_FOLD_PROB) {
      // Fast trash-hand fold ONLY when unopened & no prior fast fold (<=25%): total 1,200 ~ 1,900ms
      thinkMinMs = 850;
      thinkMaxMs = 1400;
    } else {
      // Raised/3-bet preflop OR marginal/standard hand OR anti-chain guard: total 2,000 ~ 3,600ms
      thinkMinMs = 1650;
      thinkMaxMs = 3100;
    }
  } else if (input.street === 'river') {
    // River board reading + value/bluff check: total 2,100 ~ 3,700ms
    thinkMinMs = 1750;
    thinkMaxMs = 3200;
  } else {
    // Flop / Turn board reading: total 1,800 ~ 3,300ms (>= 1.8s strictly guaranteed)
    thinkMinMs = 1450;
    thinkMaxMs = 2800;
  }

  const thinkMs = Math.round(thinkMinMs + durationRand * (thinkMaxMs - thinkMinMs));
  let baseDelay = breathBufferMs + thinkMs;

  // Enforce situation-specific floors
  if (input.street === 'flop' || input.street === 'turn' || input.street === 'river') {
    baseDelay = Math.max(BOT_POSTFLOP_MIN_DELAY_MS, baseDelay);
  }
  if (prevBotWasFastFold) {
    baseDelay = Math.max(BOT_CHAIN_BREAK_MIN_DELAY_MS, baseDelay);
  }
  baseDelay = Math.max(BOT_ABSOLUTE_MIN_DELAY_MS, baseDelay);

  const failoverOffset =
    input.executorRank <= 0
      ? 0
      : input.executorRank === 1
        ? BOT_FAILOVER_SECOND_HUMAN_OFFSET_MS
        : BOT_FAILOVER_THIRD_PLUS_HUMAN_OFFSET_MS;

  const rawTotal = baseDelay + failoverOffset;

  // Turn timeout safety cap: ALWAYS act comfortably before the 25s server deadline,
  // while NEVER dipping below the 1,100ms absolute floor
  const maxSafeDelayMs =
    typeof input.remainingTurnMs === 'number' && Number.isFinite(input.remainingTurnMs)
      ? Math.max(
          BOT_ABSOLUTE_MIN_DELAY_MS,
          Math.min(14000, Math.floor(input.remainingTurnMs - 3500)),
        )
      : 14000;

  return Math.max(BOT_ABSOLUTE_MIN_DELAY_MS, Math.min(rawTotal, maxSafeDelayMs));
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Builds a seamless `RoomPlayerPublicMeta` for a ranked AI seat (STRICTLY in-memory,
 * ZERO writes to `player_profiles` / `user_badges` / leaderboard) so tapping a ranked
 * opponent seat opens `PlayerBadgePopover` identically to a real human player.
 */
export function buildRankedBotPublicMeta(player: Player): RoomPlayerPublicMeta {
  const seed = hashSeed(player.id);
  const lp = clampRankedBotLp(player.bot_lp ?? 1000);
  const persona: BotPersona =
    player.bot_persona ?? resolveRankedBotPersona(lp, lp);

  // Never allow `weekly_top_100` on AI bots (defense-in-depth)
  const rawBadgeId =
    player.bot_badge_id && player.bot_badge_id !== 'weekly_top_100' && BADGE_BY_ID[player.bot_badge_id]
      ? player.bot_badge_id
      : null;

  let gamesPlayed: number;
  let winRatePct: number;
  switch (persona) {
    case 'rookie':
      gamesPlayed = 2 + (seed % 9); // 2~10
      winRatePct = 10 + ((seed >>> 4) % 9); // 10~18%
      break;
    case 'regular':
      gamesPlayed = 14 + (seed % 26); // 14~39
      winRatePct = 14 + ((seed >>> 4) % 9); // 14~22%
      break;
    case 'tag':
      gamesPlayed = 34 + (seed % 48); // 34~81
      winRatePct = 17 + ((seed >>> 4) % 9); // 17~25%
      break;
    case 'shark':
      gamesPlayed = 62 + (seed % 92); // 62~153
      winRatePct = 20 + ((seed >>> 4) % 10); // 20~29%
      break;
  }

  // Keep `games_20` badge count consistent with displayed games_played
  if (rawBadgeId === 'games_20' && typeof player.bot_badge_count === 'number') {
    gamesPlayed = Math.max(gamesPlayed, player.bot_badge_count);
  }

  const wins = Math.max(
    rawBadgeId === 'first_win' || rawBadgeId === 'phoenix' || rawBadgeId === 'win_streak_3' ? 1 : 0,
    Math.round((gamesPlayed * winRatePct) / 100),
  );
  const top3 = Math.min(gamesPlayed, Math.max(wins, Math.round(gamesPlayed * 0.52)));

  const badgeDef = rawBadgeId ? BADGE_BY_ID[rawBadgeId] : null;
  const metadata: BadgeMetadata | null = badgeDef
    ? badgeDef.displayMode === 'milestone'
      ? {}
      : {
          count:
            typeof player.bot_badge_count === 'number' && player.bot_badge_count > 0
              ? player.bot_badge_count
              : badgeDef.target,
        }
    : null;

  return {
    user_id: player.id,
    nickname: player.nickname,
    lp,
    games_played: gamesPlayed,
    first_place_count: wins,
    top3_count: top3,
    equipped_badge_id: rawBadgeId,
    equipped_badge_metadata: metadata,
    equipped_badge_unlocked_at: null,
  };
}

// ============================================================================
// Pure Mirror of Step 3-10.3 Effective-BB Preflop All-In Defense Line
// (Matches server SQL `private.should_call_preflop_allin` 1:1 for unit testing)
// ============================================================================

const RANK_TO_NUM: Record<string, number> = {
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '7': 7,
  '8': 8,
  '9': 9,
  T: 10,
  J: 11,
  Q: 12,
  K: 13,
  A: 14,
};

export interface NormalizedPreflopHand {
  highRank: number;
  lowRank: number;
  isPair: boolean;
  isSuited: boolean;
}

/**
 * Normalizes a 2-card holding into `(highRank >= lowRank, isPair, isSuited)`
 * so card order (`['As','Kc']` vs `['Kc','As']`) is 100% invariant.
 */
export function parseNormalizedPreflopHand(
  holeCards: readonly string[],
): NormalizedPreflopHand | null {
  if (!Array.isArray(holeCards) || holeCards.length !== 2) return null;
  const c1 = holeCards[0];
  const c2 = holeCards[1];
  if (typeof c1 !== 'string' || typeof c2 !== 'string' || c1.length !== 2 || c2.length !== 2) {
    return null;
  }
  const r1 = RANK_TO_NUM[c1[0]];
  const r2 = RANK_TO_NUM[c2[0]];
  const s1 = c1[1];
  const s2 = c2[1];
  if (!r1 || !r2) return null;

  const highRank = Math.max(r1, r2);
  const lowRank = Math.min(r1, r2);
  return {
    highRank,
    lowRank,
    isPair: highRank === lowRank,
    isSuited: s1 === s2,
  };
}

export interface PreflopAllInDefenseInput {
  holeCards: readonly string[];
  aiRemainingChips: number;
  aiCurrentBet: number;
  raiserTotalBet: number;
  bigBlind: number;
  pot: number;
  persona: BotPersona;
  botLp?: number;
  isMultiway?: boolean;
  recent15BbShovesIn8Hands?: number;
  consecutive20BbShoves?: number;
  roll?: number;
}

export function isPreflopShoveSpammer(
  recent15BbShovesIn8Hands: number,
  consecutive20BbShoves: number,
): boolean {
  return recent15BbShovesIn8Hands >= 3 || consecutive20BbShoves >= 2;
}

/**
 * Pure mirror of `private.should_call_preflop_allin(...)` (Step 3-10.3).
 */
export function evaluatePreflopAllInDefense(input: PreflopAllInDefenseInput): boolean {
  const hand = parseNormalizedPreflopHand(input.holeCards);
  if (!hand) return false;

  const bb = Math.max(10, Number.isFinite(input.bigBlind) && input.bigBlind > 0 ? input.bigBlind : 10);
  const aiRemaining = Math.max(0, input.aiRemainingChips);
  const aiCurrent = Math.max(0, input.aiCurrentBet);
  const aiTotalStack = Math.max(1, aiRemaining + aiCurrent);
  const rawRaiserTotal = Math.max(0, input.raiserTotalBet);
  const rawEffectiveBb = Math.min(aiTotalStack, rawRaiserTotal) / bb;
  // Never misclassify missing/0 raiser bet as <= 5BB short stack; fallback safely to deep stack BB
  const effectiveBb = rawEffectiveBb > 0 ? rawEffectiveBb : aiTotalStack / bb;
  const callAmt = Math.min(aiRemaining, Math.max(0, rawRaiserTotal - aiCurrent));
  const potOdds = callAmt / Math.max(1, input.pot + callAmt);
  const isPotCommitted = aiCurrent / aiTotalStack >= 0.5;
  const roll = input.roll ?? 0.5;

  const { highRank: hi, lowRank: lo, isPair, isSuited } = hand;
  const isQqPlusAk = (isPair && hi >= 12) || (hi === 14 && lo === 13);
  const isJjPlusAk = (isPair && hi >= 11) || (hi === 14 && lo === 13);
  const isTtPlusAqsAk =
    (isPair && hi >= 10) || (hi === 14 && lo === 13) || (hi === 14 && lo === 12 && isSuited);
  const isTtPlusAq = (isPair && hi >= 10) || (hi === 14 && lo >= 12);
  const is99PlusAjsAqo =
    (isPair && hi >= 9) || (hi === 14 && lo >= 12) || (hi === 14 && lo === 11 && isSuited);

  if (isPotCommitted) {
    return isPair || hi === 14 || (hi >= 12 && lo >= 10);
  }

  if (input.isMultiway) {
    return effectiveBb > 15 ? isQqPlusAk : isTtPlusAq;
  }

  const spammer = isPreflopShoveSpammer(
    input.recent15BbShovesIn8Hands ?? 0,
    input.consecutive20BbShoves ?? 0,
  );
  if (spammer && effectiveBb > 15) {
    return input.persona === 'tag' ? isJjPlusAk : is99PlusAjsAqo;
  }

  // [A] Deep Stack (`effective_bb >= 25`)
  if (effectiveBb >= 25) {
    if (isQqPlusAk) return true;
    const isLowTier = input.persona === 'rookie' || (input.botLp ?? 1000) < 1100;
    if (isLowTier && ((isPair && hi === 11) || (hi === 14 && lo === 12 && isSuited)) && roll < 0.15) {
      return true;
    }
    return false;
  }

  // [B] Middle Stack (`15 < effective_bb < 25`)
  if (effectiveBb > 15) {
    if (isTtPlusAqsAk) return true;
    if (
      input.persona === 'shark' &&
      ((isPair && hi === 9) || (hi === 14 && lo === 12 && !isSuited)) &&
      roll < 0.5
    ) {
      return true;
    }
    return false;
  }

  // [C1] Short Stack (`10 < effective_bb <= 15`): 77+, ATs+, AJo+, KQs
  if (effectiveBb > 10) {
    return (
      (isPair && hi >= 7) ||
      (hi === 14 && (lo >= 11 || (isSuited && lo >= 10))) ||
      (hi === 13 && lo === 12 && isSuited)
    );
  }

  // [C2] Short Stack (`effective_bb <= 10`): 66+, A9s+, ATo+, KJs+, QJs
  if (
    (isPair && hi >= 6) ||
    (hi === 14 && (lo >= 10 || (isSuited && lo >= 9))) ||
    (hi === 13 && lo >= 11 && isSuited) ||
    (hi === 12 && lo === 11 && isSuited)
  ) {
    return true;
  }

  // Ultra-short (`<= 5BB`) slight pot-odds relaxation
  if (effectiveBb <= 5 && potOdds <= 0.38) {
    return (
      (isPair && hi >= 5) ||
      (hi === 14 && (lo >= 9 || (isSuited && lo >= 7))) ||
      (hi === 13 && (lo >= 12 || (isSuited && lo >= 10))) ||
      (hi === 12 && lo >= 10 && isSuited) ||
      (hi === 11 && lo === 10 && isSuited)
    );
  }

  return false;
}

export interface PreflopAllInGuardInput extends PreflopAllInDefenseInput {
  seatIndex: number;
  handNumber: number;
  raiserIsAllIn: boolean;
}

export interface PreflopAllInGuardDecision {
  triggered: boolean;
  action: 'fold' | 'call' | null;
  effectiveBB: number;
  potCommitted: boolean;
  farmingTriggered: boolean;
  log: string | null;
}

/**
 * Pure mirror of Step 3-10.4 Priority #1 hard early-exit preflop all-in guard.
 * Immediately returns `{ action: 'fold' }` when outside range so no persona/random
 * logic can ever override it, and formats the exact `[AI-PreflopAllIn]` 1-line log.
 */
export function decidePreflopAllInGuard(
  input: PreflopAllInGuardInput,
): PreflopAllInGuardDecision {
  const bb = Math.max(10, Number.isFinite(input.bigBlind) && input.bigBlind > 0 ? input.bigBlind : 10);
  const aiRemaining = Math.max(0, input.aiRemainingChips);
  const aiCurrent = Math.max(0, input.aiCurrentBet);
  const aiTotalStack = Math.max(1, aiRemaining + aiCurrent);
  const toCall = Math.max(0, Math.max(0, input.raiserTotalBet) - aiCurrent);
  const callAmt = Math.min(aiRemaining, toCall);
  const stackRatio = aiRemaining > 0 ? callAmt / aiRemaining : 0;

  const triggered =
    toCall > 0 &&
    (input.raiserIsAllIn ||
      stackRatio >= 0.6 ||
      (toCall >= bb * 15 && input.raiserTotalBet >= bb * 15));

  if (!triggered) {
    return {
      triggered: false,
      action: null,
      effectiveBB: 0,
      potCommitted: false,
      farmingTriggered: false,
      log: null,
    };
  }

  const rawEffBb = Math.min(aiTotalStack, Math.max(0, input.raiserTotalBet)) / bb;
  const effectiveBB = Math.round((rawEffBb > 0 ? rawEffBb : aiTotalStack / bb) * 100) / 100;
  const potCommitted = aiCurrent / aiTotalStack >= 0.5;
  const farmingTriggered =
    !input.isMultiway &&
    isPreflopShoveSpammer(
      input.recent15BbShovesIn8Hands ?? 0,
      input.consecutive20BbShoves ?? 0,
    );

  const shouldCall = evaluatePreflopAllInDefense(input);
  const action: 'fold' | 'call' = shouldCall ? 'call' : 'fold';
  const log = `[AI-PreflopAllIn] seat=${input.seatIndex} hand=${input.handNumber} effectiveBB=${effectiveBB} potCommitted=${potCommitted} multiway=${Boolean(input.isMultiway)} farmingTriggered=${farmingTriggered} decision=${action}`;

  if (!shouldCall) {
    return {
      triggered: true,
      action: 'fold',
      effectiveBB,
      potCommitted,
      farmingTriggered,
      log,
    };
  }

  return {
    triggered: true,
    action: 'call',
    effectiveBB,
    potCommitted,
    farmingTriggered,
    log,
  };
}
