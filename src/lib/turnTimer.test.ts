import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FRIENDLY_TURN_TIMER_SECONDS,
  FRIENDLY_TURN_TIMER_OPTION_META,
  FRIENDLY_TURN_TIMER_OPTIONS,
  LEGACY_ONLINE_TURN_TIMER_FALLBACK_SECONDS,
  RANKED_TURN_TIMER_SECONDS,
  formatTurnTimerLabel,
  getFriendlyTurnTimerMeta,
  isAllowedFriendlyTurnTimer,
  resolveRoomTurnTimerSeconds,
  sanitizeFriendlyTurnTimer,
} from './turnTimer';
import { getHumanizedBotDelayMs } from './botEngine';

describe('Friendly Turn Timer Options, Validation & Backward Compatibility', () => {
  it('exposes the exact 3 friendly options with 45s recommended default', () => {
    expect(FRIENDLY_TURN_TIMER_OPTIONS).toEqual([25, 45, 60]);
    expect(DEFAULT_FRIENDLY_TURN_TIMER_SECONDS).toBe(45);
    expect(RANKED_TURN_TIMER_SECONDS).toBe(25);
    expect(LEGACY_ONLINE_TURN_TIMER_FALLBACK_SECONDS).toBe(25);
    expect(FRIENDLY_TURN_TIMER_OPTION_META.map((o) => o.label)).toEqual([
      '25초 (빠름)',
      '45초 (추천)',
      '60초 (여유)',
    ]);
  });

  it('validates allowed friendly values (25, 45, 60) and falls back invalid inputs to 45s', () => {
    expect(isAllowedFriendlyTurnTimer(25)).toBe(true);
    expect(isAllowedFriendlyTurnTimer(45)).toBe(true);
    expect(isAllowedFriendlyTurnTimer(60)).toBe(true);
    expect(isAllowedFriendlyTurnTimer(30)).toBe(false);
    expect(isAllowedFriendlyTurnTimer(null)).toBe(false);
    expect(isAllowedFriendlyTurnTimer('45')).toBe(false);

    expect(sanitizeFriendlyTurnTimer(25)).toBe(25);
    expect(sanitizeFriendlyTurnTimer(45)).toBe(45);
    expect(sanitizeFriendlyTurnTimer(60)).toBe(60);

    // Invalid / missing creation or update values always fall back to 45
    expect(sanitizeFriendlyTurnTimer(undefined)).toBe(45);
    expect(sanitizeFriendlyTurnTimer(null)).toBe(45);
    expect(sanitizeFriendlyTurnTimer(0)).toBe(45);
    expect(sanitizeFriendlyTurnTimer(-10)).toBe(45);
    expect(sanitizeFriendlyTurnTimer(15)).toBe(45);
    expect(sanitizeFriendlyTurnTimer(30)).toBe(45);
    expect(sanitizeFriendlyTurnTimer(90)).toBe(45);
    expect(sanitizeFriendlyTurnTimer(Number.NaN)).toBe(45);
    expect(sanitizeFriendlyTurnTimer('60')).toBe(45);
  });

  it('keeps ranked fixed at 25s, offline untimed (null), and falls back legacy NULL friendly rows to 25s', () => {
    // Official Ranked: ALWAYS 25s regardless of stored value
    expect(
      resolveRoomTurnTimerSeconds({ game_mode: 'online', is_ranked: true, turn_timer_seconds: 25 }),
    ).toBe(25);
    expect(
      resolveRoomTurnTimerSeconds({ game_mode: 'online', is_ranked: true, turn_timer_seconds: 60 }),
    ).toBe(25);
    expect(
      resolveRoomTurnTimerSeconds({ game_mode: 'online', is_ranked: true, turn_timer_seconds: null }),
    ).toBe(25);

    // Offline chip board: ALWAYS null (untimed)
    expect(
      resolveRoomTurnTimerSeconds({ game_mode: 'offline', is_ranked: false, turn_timer_seconds: null }),
    ).toBeNull();
    expect(
      resolveRoomTurnTimerSeconds({ game_mode: 'offline', is_ranked: false, turn_timer_seconds: 45 }),
    ).toBeNull();

    // Friendly online rooms: allowed values preserved
    expect(
      resolveRoomTurnTimerSeconds({ game_mode: 'online', is_ranked: false, turn_timer_seconds: 25 }),
    ).toBe(25);
    expect(
      resolveRoomTurnTimerSeconds({ game_mode: 'online', is_ranked: false, turn_timer_seconds: 45 }),
    ).toBe(45);
    expect(
      resolveRoomTurnTimerSeconds({ game_mode: 'online', is_ranked: false, turn_timer_seconds: 60 }),
    ).toBe(60);

    // Legacy DB compatibility: NULL friendly room safely falls back to 25s
    expect(
      resolveRoomTurnTimerSeconds({ game_mode: 'online', is_ranked: false, turn_timer_seconds: null }),
    ).toBe(25);
    expect(
      resolveRoomTurnTimerSeconds({
        game_mode: 'online',
        is_ranked: false,
        turn_timer_seconds: undefined,
      }),
    ).toBe(25);

    // Unexpected non-null invalid value in friendly room falls back to 45s
    expect(
      resolveRoomTurnTimerSeconds({ game_mode: 'online', is_ranked: false, turn_timer_seconds: 30 }),
    ).toBe(45);
    expect(
      resolveRoomTurnTimerSeconds({ game_mode: 'online', is_ranked: false, turn_timer_seconds: 120 }),
    ).toBe(45);
  });

  it('formats UI badge labels and metadata consistently', () => {
    expect(formatTurnTimerLabel(25)).toBe('턴 25초');
    expect(formatTurnTimerLabel(45)).toBe('턴 45초');
    expect(formatTurnTimerLabel(60)).toBe('턴 60초');
    expect(formatTurnTimerLabel(null)).toBeNull();
    expect(formatTurnTimerLabel(0)).toBeNull();

    expect(getFriendlyTurnTimerMeta(25)?.label).toBe('25초 (빠름)');
    expect(getFriendlyTurnTimerMeta(45)?.label).toBe('45초 (추천)');
    expect(getFriendlyTurnTimerMeta(60)?.label).toBe('60초 (여유)');
    expect(getFriendlyTurnTimerMeta(30)).toBeNull();
  });

  it('keeps AI bot thinking rhythm completely invariant across 25s, 45s, and 60s room timers', () => {
    const baseInput = {
      street: 'flop' as const,
      facingBet: 20,
      actorChips: 950,
      pot: 80,
      executorRank: 0,
      rng: () => 0.4,
      rhythmRng: () => 0.5,
      bufferRng: () => 0.5,
    };

    const delay25 = getHumanizedBotDelayMs({ ...baseInput, remainingTurnMs: 25_000 });
    const delay45 = getHumanizedBotDelayMs({ ...baseInput, remainingTurnMs: 45_000 });
    const delay60 = getHumanizedBotDelayMs({ ...baseInput, remainingTurnMs: 60_000 });

    expect(delay25).toBe(delay45);
    expect(delay45).toBe(delay60);
    expect(delay45).toBeGreaterThanOrEqual(1800);
    expect(delay45).toBeLessThanOrEqual(3500);
  });
});
