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

export interface HumanizedBotDelayInput {
  street: Street;
  facingBet: number;
  actorChips: number;
  pot: number;
  executorRank: number;
  /** True if another contender in this hand is already all-in */
  hasAllInOpponent?: boolean;
  /** Remaining milliseconds until server `turn_deadline_at` (used as strict timeout safety cap) */
  remainingTurnMs?: number;
  /** Optional RNG for selecting duration inside the active rhythm band */
  rng?: () => number;
  /** Optional RNG for selecting snap (~30%) / tank (~15%) rhythm mode */
  rhythmRng?: () => number;
}

/**
 * Humanized poker thinking rhythm before calling `execute_bot_turn`:
 * - Snap action (~30% on routine preflop):    0.5 ~ 0.9s  (breaks mechanical cadence)
 * - Serious tank (~15% on turn/river big bet or all-in): 3.8 ~ 5.5s
 * - Standard humanized cadence:
 *   * Preflop:    0.9 ~ 1.8s
 *   * Flop/Turn:  1.4 ~ 3.0s
 *   * River:      1.8 ~ 3.4s
 * Non-primary failover executors wait a staggered offset, and the final delay is ALWAYS
 * clamped below the remaining turn deadline so a bot never hits the 25s turn timeout.
 */
export function getHumanizedBotDelayMs(input: HumanizedBotDelayInput): number {
  const clamp01 = (v: number) => Math.max(0, Math.min(0.9999, v));
  const durationRand = clamp01((input.rng ?? Math.random)());
  const rhythmRand = clamp01((input.rhythmRng ?? Math.random)());

  const isFacingBigPostflopBetOrAllIn =
    (input.facingBet > 0 &&
      (input.facingBet >= input.actorChips * 0.35 ||
        (input.pot > 0 && input.facingBet >= input.pot * 0.4))) ||
    (Boolean(input.hasAllInOpponent) && input.facingBet > 0);

  const isFacingPreflopAllInOrJam =
    (input.facingBet > 0 && input.facingBet >= input.actorChips * 0.35) ||
    (Boolean(input.hasAllInOpponent) && input.facingBet > 0);

  let minMs: number;
  let maxMs: number;

  if (
    (input.street === 'turn' || input.street === 'river') &&
    isFacingBigPostflopBetOrAllIn &&
    rhythmRand < 0.15
  ) {
    // Occasional serious tank (~15%) facing big turn/river bet or all-in
    minMs = 3800;
    maxMs = 5500;
  } else if (
    input.street === 'preflop' &&
    !isFacingPreflopAllInOrJam &&
    rhythmRand < 0.3
  ) {
    // Snappy preflop fast fold / routine decision (~30%)
    minMs = 500;
    maxMs = 900;
  } else if (input.street === 'river') {
    minMs = 1800;
    maxMs = 3400;
  } else if (input.street === 'flop' || input.street === 'turn') {
    minMs = 1400;
    maxMs = 3000;
  } else {
    minMs = 900;
    maxMs = 1800;
  }

  const baseDelay = Math.round(minMs + durationRand * (maxMs - minMs));
  const failoverOffset =
    input.executorRank > 0 ? 1800 + (input.executorRank - 1) * 900 : 0;

  const rawTotal = baseDelay + failoverOffset;

  // Turn timeout safety cap: ALWAYS act comfortably before the 25s server deadline expires
  const maxSafeDelayMs =
    typeof input.remainingTurnMs === 'number' && Number.isFinite(input.remainingTurnMs)
      ? Math.max(500, Math.min(14000, Math.floor(input.remainingTurnMs - 3500)))
      : 14000;

  return Math.min(rawTotal, maxSafeDelayMs);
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
