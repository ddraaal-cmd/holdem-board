import type { GameMode } from '../types/game';

export const RANKED_TURN_TIMER_SECONDS = 25 as const;
export const LEGACY_ONLINE_TURN_TIMER_FALLBACK_SECONDS = 25 as const;
export const DEFAULT_FRIENDLY_TURN_TIMER_SECONDS = 45 as const;
export const FRIENDLY_TURN_TIMER_OPTIONS = [25, 45, 60] as const;

export type FriendlyTurnTimerSeconds = (typeof FRIENDLY_TURN_TIMER_OPTIONS)[number];

export interface FriendlyTurnTimerOptionMeta {
  seconds: FriendlyTurnTimerSeconds;
  label: string;
  shortLabel: string;
  tag: string;
}

export const FRIENDLY_TURN_TIMER_OPTION_META: readonly FriendlyTurnTimerOptionMeta[] = [
  { seconds: 25, label: '25초 (빠름)', shortLabel: '25초', tag: '빠름' },
  { seconds: 45, label: '45초 (추천)', shortLabel: '45초', tag: '추천' },
  { seconds: 60, label: '60초 (여유)', shortLabel: '60초', tag: '여유' },
] as const;

/**
 * Type guard checking whether a value is one of the allowed Friendly turn timer options (25, 45, 60).
 */
export function isAllowedFriendlyTurnTimer(value: unknown): value is FriendlyTurnTimerSeconds {
  return value === 25 || value === 45 || value === 60;
}

/**
 * Validates and normalizes user-supplied Friendly turn timer input (room creation / host update).
 * Strictly allows 25, 45, or 60; any other value safely falls back to the 45s default.
 */
export function sanitizeFriendlyTurnTimer(value: unknown): FriendlyTurnTimerSeconds {
  if (isAllowedFriendlyTurnTimer(value)) {
    return value;
  }
  return DEFAULT_FRIENDLY_TURN_TIMER_SECONDS;
}

export interface RoomTurnTimerTarget {
  game_mode: GameMode;
  is_ranked: boolean;
  turn_timer_seconds: number | null | undefined;
}

/**
 * Resolves the effective turn timer (in seconds) for a room record:
 * - Offline chip board (`game_mode !== 'online'`): strictly `null` (untimed)
 * - Official Ranked (`is_ranked === true`): strictly `25` (immutable)
 * - Friendly Online (`game_mode === 'online' && !is_ranked`):
 *   - Legacy DB records with `NULL` safely fall back to `25` seconds
 *   - Allowed values (`25`, `45`, `60`) are returned as-is
 *   - Any unexpected non-null invalid value falls back to `45` seconds
 */
export function resolveRoomTurnTimerSeconds(room: RoomTurnTimerTarget): number | null {
  if (room.game_mode !== 'online') {
    return null;
  }

  if (room.is_ranked) {
    return RANKED_TURN_TIMER_SECONDS;
  }

  if (room.turn_timer_seconds === null || room.turn_timer_seconds === undefined) {
    return LEGACY_ONLINE_TURN_TIMER_FALLBACK_SECONDS;
  }

  return sanitizeFriendlyTurnTimer(room.turn_timer_seconds);
}

/**
 * Returns metadata (label/tag) for a Friendly turn timer option, or `null` if unmatched.
 */
export function getFriendlyTurnTimerMeta(seconds: number | null | undefined): FriendlyTurnTimerOptionMeta | null {
  if (!isAllowedFriendlyTurnTimer(seconds)) return null;
  return FRIENDLY_TURN_TIMER_OPTION_META.find((opt) => opt.seconds === seconds) ?? null;
}

/**
 * Formats the compact UI badge text for a resolved turn timer (e.g., `턴 45초`).
 */
export function formatTurnTimerLabel(seconds: number | null | undefined): string | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  return `턴 ${Math.floor(seconds)}초`;
}
