import { describe, expect, it } from 'vitest';
import {
  CARD_PEEL_REVEAL_THRESHOLD_PCT,
  INSUFFICIENT_HANDS_LABEL,
  computeCardPeelProgressPct,
  extractQuotaPatchFromResponse,
  formatRelativeTimeKo,
  getGodEyeCategoryMeta,
  resolveGodEyeEntryState,
  type GodEyeCategoryCode,
  type GodEyeQuota,
} from './godEyeService';

describe('Step 4-3: AI God Eye Frontend State, Card Peeling & Quota Helpers', () => {
  const fullQuota: GodEyeQuota = {
    daily_free_limit: 2,
    daily_free_used: 0,
    daily_free_remaining: 2,
    stored_tickets: 3,
    next_reset_at: '2026-12-31T15:00:00Z',
  };

  it('resolves entry button state in strict priority: unlocked -> <3 hands -> daily free -> stored tickets -> exhausted', () => {
    // 1. Already unlocked ALWAYS wins (even if 0 free & 0 tickets & 0 valid raw hands after 14 days!)
    const unlocked = resolveGodEyeEntryState({
      isUnlocked: true,
      canOpen: true,
      validHandCount: 0,
      quota: { ...fullQuota, daily_free_remaining: 0, stored_tickets: 0 },
    });
    expect(unlocked.statusKind).toBe('unlocked');
    expect(unlocked.badgeLabel).toBe('다시 보기 (무료)');
    expect(unlocked.disabled).toBe(false);

    // 2. Fewer than 3 valid hands -> disabled with exact Korean hint
    const shortMatch = resolveGodEyeEntryState({
      isUnlocked: false,
      canOpen: false,
      validHandCount: 2,
      quota: fullQuota,
    });
    expect(shortMatch.statusKind).toBe('insufficient_hands');
    expect(shortMatch.badgeLabel).toBe(INSUFFICIENT_HANDS_LABEL);
    expect(shortMatch.disabled).toBe(true);

    // 3. Daily free remaining > 0 -> prioritizes daily free over stored tickets
    const freeFirst = resolveGodEyeEntryState({
      isUnlocked: false,
      canOpen: true,
      validHandCount: 8,
      quota: fullQuota,
    });
    expect(freeFirst.statusKind).toBe('daily_free');
    expect(freeFirst.badgeLabel).toBe('오늘 무료 2/2 사용');
    expect(freeFirst.disabled).toBe(false);

    // 4. Daily free exhausted & stored tickets > 0 -> uses 1 stored ticket
    const ticketUse = resolveGodEyeEntryState({
      isUnlocked: false,
      canOpen: true,
      validHandCount: 8,
      quota: { ...fullQuota, daily_free_used: 2, daily_free_remaining: 0, stored_tickets: 3 },
    });
    expect(ticketUse.statusKind).toBe('ticket');
    expect(ticketUse.badgeLabel).toBe('우승 티켓 1장 사용 (보유 3장)');

    // 5. Both daily free & tickets exhausted -> shows toast on click
    const exhausted = resolveGodEyeEntryState({
      isUnlocked: false,
      canOpen: true,
      validHandCount: 8,
      quota: { ...fullQuota, daily_free_used: 2, daily_free_remaining: 0, stored_tickets: 0 },
    });
    expect(exhausted.statusKind).toBe('exhausted');
    expect(exhausted.showExhaustedToastOnClick).toBe(true);
    expect(exhausted.disabled).toBe(false);
  });

  it('computes smooth card peel progress (0..100%) crossing the 55% reveal threshold cleanly', () => {
    expect(computeCardPeelProgressPct(0, 0, 120)).toBe(0);
    expect(computeCardPeelProgressPct(20, 20, 120)).toBeLessThan(CARD_PEEL_REVEAL_THRESHOLD_PCT);
    expect(computeCardPeelProgressPct(60, 60, 120)).toBeGreaterThanOrEqual(
      CARD_PEEL_REVEAL_THRESHOLD_PCT,
    );
    expect(computeCardPeelProgressPct(0, 95, 120)).toBeGreaterThanOrEqual(
      CARD_PEEL_REVEAL_THRESHOLD_PCT,
    );
    expect(computeCardPeelProgressPct(240, 240, 120)).toBe(100);
  });

  it('formats relative Korean timestamps, category badges, and quota patches cleanly', () => {
    const now = Date.parse('2026-12-31T02:00:00Z');
    expect(formatRelativeTimeKo('2026-12-31T01:59:40Z', now)).toBe('방금 전');
    expect(formatRelativeTimeKo('2026-12-31T01:45:00Z', now)).toBe('15분 전');
    expect(formatRelativeTimeKo('2026-12-30T23:00:00Z', now)).toBe('3시간 전');
    expect(formatRelativeTimeKo('2026-12-26T02:00:00Z', now)).toBe('5일 전');

    const codes: GodEyeCategoryCode[] = [
      'BLUFF_SHOCK',
      'HERO_FOLD',
      'ICE_HEART_SNIPE',
      'ALLIN_CLASH',
      'COOLER_REVERSAL',
      'BIG_POT',
    ];
    for (const c of codes) {
      const meta = getGodEyeCategoryMeta(c);
      expect(meta.label.length).toBeGreaterThan(1);
      expect(meta.label).not.toMatch(/AI|봇|Bot/i);
    }

    const patch = extractQuotaPatchFromResponse({
      ok: true,
      access: {
        ok: true,
        charged: true,
        source: 'daily_free',
        daily_free_limit: 2,
        daily_free_used: 1,
        daily_free_remaining: 1,
        stored_tickets: 2,
      },
    });
    expect(patch).toEqual({
      daily_free_limit: 2,
      daily_free_used: 1,
      daily_free_remaining: 1,
      stored_tickets: 2,
    });
  });
});
