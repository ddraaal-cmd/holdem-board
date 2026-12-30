import { describe, expect, it } from 'vitest';
import type { Player } from '../types/game';
import {
  RANKED_BOT_LP_CAP,
  RANKED_BOT_LP_MIN,
  buildRankedBotPublicMeta,
  clampRankedBotLp,
  getBotExecutorRank,
  getHumanizedBotDelayMs,
  getRankedQueueStageMessage,
  resolveRankedBotPersona,
  selectBotExecutorUserId,
} from './botEngine';

function makePlayer(overrides: Partial<Player>): Player {
  return {
    id: overrides.id ?? 'p-1',
    room_id: 'r-1',
    user_id: overrides.user_id !== undefined ? overrides.user_id : 'u-1',
    nickname: overrides.nickname ?? 'Player',
    seat_index: overrides.seat_index ?? 0,
    chips: overrides.chips ?? 1000,
    hand_start_chips: 1000,
    current_bet: 0,
    total_hand_bet: 0,
    is_folded: false,
    is_all_in: false,
    has_acted: false,
    is_eliminated: overrides.is_eliminated ?? false,
    finish_rank: null,
    consecutive_timeouts: 0,
    is_sitting_out: overrides.is_sitting_out ?? false,
    has_left: overrides.has_left ?? false,
    is_bot: overrides.is_bot ?? false,
    bot_style: overrides.bot_style ?? null,
    bot_lp: overrides.bot_lp ?? null,
    bot_persona: overrides.bot_persona ?? null,
    bot_badge_id: overrides.bot_badge_id ?? null,
    bot_badge_count: overrides.bot_badge_count ?? null,
    lp_before: null,
    lp_base_delta: null,
    lp_elo_delta: null,
    lp_shield_applied: false,
    lp_table_avg: null,
    lp_delta: null,
    lp_after: null,
    joined_at: new Date().toISOString(),
  };
}

describe('Step 3-6: Ranked AI Bot Engine, Failover & Zero-AI Exposure Helpers', () => {
  it('enforces 850..1420 LP clamp and maps personas cleanly (high-tier >=1400 always deploys shark)', () => {
    expect(clampRankedBotLp(700)).toBe(RANKED_BOT_LP_MIN);
    expect(clampRankedBotLp(1750)).toBe(RANKED_BOT_LP_CAP);
    expect(clampRankedBotLp(1180)).toBe(1180);

    expect(resolveRankedBotPersona(980, 1000)).toBe('rookie');
    expect(resolveRankedBotPersona(1020, 1000)).toBe('rookie');
    expect(resolveRankedBotPersona(1021, 1100)).toBe('regular');
    expect(resolveRankedBotPersona(1249, 1200)).toBe('regular');
    expect(resolveRankedBotPersona(1250, 1280)).toBe('tag');
    expect(resolveRankedBotPersona(1379, 1340)).toBe('tag');
    expect(resolveRankedBotPersona(1380, 1350)).toBe('shark');
    expect(resolveRankedBotPersona(1350, 1650)).toBe('shark');
  });

  it('produces natural humanized thinking delays per street & staggered failover offset', () => {
    const preMin = getHumanizedBotDelayMs({
      street: 'preflop',
      facingBet: 10,
      actorChips: 1000,
      pot: 25,
      executorRank: 0,
      rng: () => 0,
    });
    const preMax = getHumanizedBotDelayMs({
      street: 'preflop',
      facingBet: 10,
      actorChips: 1000,
      pot: 25,
      executorRank: 0,
      rng: () => 0.999,
    });
    expect(preMin).toBeGreaterThanOrEqual(800);
    expect(preMax).toBeLessThanOrEqual(1600);

    const flopMin = getHumanizedBotDelayMs({
      street: 'flop',
      facingBet: 40,
      actorChips: 900,
      pot: 100,
      executorRank: 0,
      rng: () => 0,
    });
    const flopMax = getHumanizedBotDelayMs({
      street: 'turn',
      facingBet: 40,
      actorChips: 900,
      pot: 100,
      executorRank: 0,
      rng: () => 0.999,
    });
    expect(flopMin).toBeGreaterThanOrEqual(1400);
    expect(flopMax).toBeLessThanOrEqual(3000);

    const riverMin = getHumanizedBotDelayMs({
      street: 'river',
      facingBet: 0,
      actorChips: 800,
      pot: 200,
      executorRank: 0,
      rng: () => 0,
    });
    const allInMax = getHumanizedBotDelayMs({
      street: 'preflop',
      facingBet: 900,
      actorChips: 1000,
      pot: 950,
      executorRank: 0,
      rng: () => 0.999,
    });
    expect(riverMin).toBeGreaterThanOrEqual(2200);
    expect(allInMax).toBeLessThanOrEqual(4200);

    const backupDelay = getHumanizedBotDelayMs({
      street: 'preflop',
      facingBet: 10,
      actorChips: 1000,
      pot: 25,
      executorRank: 1,
      rng: () => 0,
    });
    expect(backupDelay).toBe(preMin + 1800);
  });

  it('deterministically elects lowest-seat active human for bot execution failover', () => {
    const players = [
      makePlayer({ id: 'p0', user_id: null, is_bot: true, seat_index: 0 }),
      makePlayer({ id: 'p1', user_id: 'u-host', seat_index: 1, has_left: true, is_sitting_out: true }),
      makePlayer({ id: 'p2', user_id: 'u-busted', seat_index: 2, is_eliminated: true, chips: 0 }),
      makePlayer({ id: 'p3', user_id: 'u-active-a', seat_index: 3 }),
      makePlayer({ id: 'p4', user_id: 'u-active-b', seat_index: 4 }),
      makePlayer({ id: 'p5', user_id: null, is_bot: true, seat_index: 5 }),
    ];

    expect(selectBotExecutorUserId(players)).toBe('u-active-a');
    expect(getBotExecutorRank(players, 'u-active-a')).toBe(0);
    expect(getBotExecutorRank(players, 'u-active-b')).toBe(1);
    expect(getBotExecutorRank(players, 'u-busted')).toBe(2);
    expect(getBotExecutorRank(players, 'u-host')).toBe(-1); // left player never executes
  });

  it('builds seamless in-memory ranked bot popover metadata and blocks weekly_top_100', () => {
    const bot = makePlayer({
      id: 'bot-uuid-1',
      user_id: null,
      is_bot: true,
      nickname: '한강샤크',
      bot_lp: 1410,
      bot_persona: 'shark',
      bot_badge_id: 'bluff_master',
      bot_badge_count: 19,
    });

    const meta = buildRankedBotPublicMeta(bot);
    expect(meta.lp).toBe(1410);
    expect(meta.equipped_badge_id).toBe('bluff_master');
    expect(meta.equipped_badge_metadata?.count).toBe(19);
    expect(meta.games_played).toBeGreaterThanOrEqual(62);

    // Defense-in-depth: even if weekly_top_100 were ever injected, strip it cleanly
    const forbiddenWeeklyBot = makePlayer({
      id: 'bot-uuid-2',
      user_id: null,
      is_bot: true,
      bot_lp: 1420,
      bot_persona: 'shark',
      bot_badge_id: 'weekly_top_100',
    });
    expect(buildRankedBotPublicMeta(forbiddenWeeklyBot).equipped_badge_id).toBeNull();
  });

  it('returns Zero-AI natural queue stage labels across 0..20s', () => {
    expect(getRankedQueueStageMessage(0)).toBe('비슷한 티어의 테이블을 찾는 중...');
    expect(getRankedQueueStageMessage(7)).toBe('비슷한 티어의 테이블을 찾는 중...');
    expect(getRankedQueueStageMessage(8)).toBe('매칭 범위를 넓혀 테이블을 찾는 중...');
    expect(getRankedQueueStageMessage(14)).toBe('매칭 범위를 넓혀 테이블을 찾는 중...');
    expect(getRankedQueueStageMessage(15)).toBe('빈 좌석을 배정하는 중...');
    expect(getRankedQueueStageMessage(20)).toBe('빈 좌석을 배정하는 중...');
    for (let s = 0; s <= 25; s++) {
      expect(getRankedQueueStageMessage(s)).not.toMatch(/AI|봇|Bot|CPU/i);
    }
  });
});
