import { describe, expect, it } from 'vitest';
import type { Player } from '../types/game';
import {
  RANKED_BOT_LP_CAP,
  RANKED_BOT_LP_MIN,
  buildRankedBotPublicMeta,
  clampRankedBotLp,
  decidePreflopAllInGuard,
  evaluatePreflopAllInDefense,
  getBotExecutorRank,
  getHumanizedBotDelayMs,
  getRankedQueueStageMessage,
  parseNormalizedPreflopHand,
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

  it('enforces >=1.1s floor, breath buffer, preflop raise/marginal separation, >=1.8s postflop & anti-chain >=1.9s', () => {
    // 1. Unopened preflop fast trash fold (<=25% prob): 1.2 ~ 1.9s (never < 1.1s!)
    const fastMin = getHumanizedBotDelayMs({
      street: 'preflop',
      facingBet: 10,
      actorChips: 1000,
      pot: 15,
      hasPreflopRaise: false,
      executorRank: 0,
      rhythmRng: () => 0.1,
      rng: () => 0,
      bufferRng: () => 0,
    });
    const fastMax = getHumanizedBotDelayMs({
      street: 'preflop',
      facingBet: 10,
      actorChips: 1000,
      pot: 15,
      hasPreflopRaise: false,
      executorRank: 0,
      rhythmRng: () => 0.21,
      rng: () => 0.999,
      bufferRng: () => 0.999,
    });
    expect(fastMin).toBe(1200);
    expect(fastMin).toBeGreaterThanOrEqual(1100);
    expect(fastMax).toBeLessThanOrEqual(1900);

    // 2. Facing preflop raise / 3-bet: fast fold FORBIDDEN even with low rhythmRng -> 2.0 ~ 3.6s
    const raisedMin = getHumanizedBotDelayMs({
      street: 'preflop',
      facingBet: 30,
      actorChips: 1000,
      pot: 45,
      hasPreflopRaise: true,
      executorRank: 0,
      rhythmRng: () => 0.05,
      rng: () => 0,
      bufferRng: () => 0,
    });
    const raisedMax = getHumanizedBotDelayMs({
      street: 'preflop',
      facingBet: 30,
      actorChips: 1000,
      pot: 45,
      hasPreflopRaise: true,
      executorRank: 0,
      rhythmRng: () => 0.05,
      rng: () => 0.999,
      bufferRng: () => 0.999,
    });
    expect(raisedMin).toBe(2000);
    expect(raisedMax).toBeLessThanOrEqual(3600);

    // 3. Anti-chain fast fold: previous AI folded in < 1.8s -> next AI forced >= 1.9s (even unopened!)
    const chainBroken = getHumanizedBotDelayMs({
      street: 'preflop',
      facingBet: 10,
      actorChips: 1000,
      pot: 15,
      hasPreflopRaise: false,
      previousBotFastFoldMs: 1450,
      executorRank: 0,
      rhythmRng: () => 0.05,
      rng: () => 0,
      bufferRng: () => 0,
    });
    expect(chainBroken).toBeGreaterThanOrEqual(1900);

    // 4. Postflop board-reading floor: Flop/Turn >= 1.8s, River >= 2.1s
    const flopMin = getHumanizedBotDelayMs({
      street: 'flop',
      facingBet: 0,
      actorChips: 900,
      pot: 100,
      executorRank: 0,
      rhythmRng: () => 0.05,
      rng: () => 0,
      bufferRng: () => 0,
    });
    const turnMax = getHumanizedBotDelayMs({
      street: 'turn',
      facingBet: 40,
      actorChips: 900,
      pot: 100,
      executorRank: 0,
      rhythmRng: () => 0.5,
      rng: () => 0.999,
      bufferRng: () => 0.999,
    });
    const riverMin = getHumanizedBotDelayMs({
      street: 'river',
      facingBet: 0,
      actorChips: 800,
      pot: 200,
      executorRank: 0,
      rhythmRng: () => 0.05,
      rng: () => 0,
      bufferRng: () => 0,
    });
    expect(flopMin).toBeGreaterThanOrEqual(1800);
    expect(turnMax).toBeLessThanOrEqual(3300);
    expect(riverMin).toBeGreaterThanOrEqual(2100);

    // 5. Serious tank (~15% on turn/river facing big bet or all-in): 3.8 ~ 5.5s
    const tankMin = getHumanizedBotDelayMs({
      street: 'river',
      facingBet: 250,
      actorChips: 600,
      pot: 300,
      executorRank: 0,
      rhythmRng: () => 0.05,
      rng: () => 0,
      bufferRng: () => 0,
    });
    const tankMax = getHumanizedBotDelayMs({
      street: 'turn',
      facingBet: 500,
      actorChips: 500,
      pot: 400,
      executorRank: 0,
      hasAllInOpponent: true,
      rhythmRng: () => 0.14,
      rng: () => 0.999,
      bufferRng: () => 0.999,
    });
    expect(tankMin).toBe(3800);
    expect(tankMax).toBeLessThanOrEqual(5500);

    // 6. Multi-human staggered failover offsets (+0ms / +1.5s / +3.0s) + strict timeout cap
    const primaryDelay = getHumanizedBotDelayMs({
      street: 'preflop',
      facingBet: 10,
      actorChips: 1000,
      pot: 15,
      hasPreflopRaise: false,
      executorRank: 0,
      rhythmRng: () => 0.5,
      rng: () => 0,
      bufferRng: () => 0,
    });
    const backupSecondDelay = getHumanizedBotDelayMs({
      street: 'preflop',
      facingBet: 10,
      actorChips: 1000,
      pot: 15,
      hasPreflopRaise: false,
      executorRank: 1,
      rhythmRng: () => 0.5,
      rng: () => 0,
      bufferRng: () => 0,
    });
    const backupThirdDelay = getHumanizedBotDelayMs({
      street: 'preflop',
      facingBet: 10,
      actorChips: 1000,
      pot: 15,
      hasPreflopRaise: false,
      executorRank: 2,
      rhythmRng: () => 0.5,
      rng: () => 0,
      bufferRng: () => 0,
    });
    const backupFourthDelay = getHumanizedBotDelayMs({
      street: 'preflop',
      facingBet: 10,
      actorChips: 1000,
      pot: 15,
      hasPreflopRaise: false,
      executorRank: 3,
      rhythmRng: () => 0.5,
      rng: () => 0,
      bufferRng: () => 0,
    });
    expect(primaryDelay).toBe(2000);
    expect(backupSecondDelay).toBe(2000 + 1500);
    expect(backupThirdDelay).toBe(2000 + 3000);
    expect(backupFourthDelay).toBe(2000 + 3000);

    const tightDeadline = getHumanizedBotDelayMs({
      street: 'river',
      facingBet: 400,
      actorChips: 500,
      pot: 400,
      executorRank: 0,
      remainingTurnMs: 2000,
      rhythmRng: () => 0.05,
      rng: () => 0.999,
    });
    expect(tightDeadline).toBe(1100);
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

  it('returns simplified 2-stage Zero-AI queue labels (+ entering transition)', () => {
    expect(getRankedQueueStageMessage(0)).toBe('비슷한 티어의 테이블을 찾는 중...');
    expect(getRankedQueueStageMessage(8)).toBe('비슷한 티어의 테이블을 찾는 중...');
    expect(getRankedQueueStageMessage(9)).toBe('매칭 범위를 넓혀 테이블을 찾는 중...');
    expect(getRankedQueueStageMessage(22)).toBe('매칭 범위를 넓혀 테이블을 찾는 중...');
    expect(getRankedQueueStageMessage(17, true)).toBe('테이블에 입장하는 중...');
    for (let s = 0; s <= 30; s++) {
      const msg = getRankedQueueStageMessage(s);
      expect(msg).not.toMatch(/AI|봇|Bot|CPU|빈 좌석/i);
    }
  });

  it('enforces Step 3-10.3 Effective-BB preflop all-in defense, shove-farming caps & multiway override', () => {
    // 1. Order-invariant normalized hand parsing ('As','Kc' === 'Kc','As')
    expect(parseNormalizedPreflopHand(['As', 'Kc'])).toEqual(
      parseNormalizedPreflopHand(['Kc', 'As']),
    );
    expect(parseNormalizedPreflopHand(['Qd', 'Ad'])).toEqual({
      highRank: 14,
      lowRank: 12,
      isPair: false,
      isSuited: true,
    });

    // 2. [A] Deep stack (>= 25BB): ONLY AA, KK, QQ, AKs, AKo call; TT/AJo/ATo/KQo ALWAYS fold
    const deepBase = {
      aiRemainingChips: 1000,
      aiCurrentBet: 0,
      raiserTotalBet: 1000,
      bigBlind: 10, // 100 BB effective
      pot: 1015,
      botLp: 1200,
      roll: 0.05,
    };
    expect(evaluatePreflopAllInDefense({ ...deepBase, holeCards: ['As', 'Ah'], persona: 'regular' })).toBe(true);
    expect(evaluatePreflopAllInDefense({ ...deepBase, holeCards: ['Qc', 'Qd'], persona: 'tag' })).toBe(true);
    expect(evaluatePreflopAllInDefense({ ...deepBase, holeCards: ['Kc', 'As'], persona: 'shark' })).toBe(true); // reversed AKo
    expect(evaluatePreflopAllInDefense({ ...deepBase, holeCards: ['Jh', 'Jd'], persona: 'regular' })).toBe(false);
    expect(evaluatePreflopAllInDefense({ ...deepBase, holeCards: ['Ad', 'Qd'], persona: 'tag' })).toBe(false);

    // Low-tier (rookie / <1100 LP) allows JJ/AQs ONLY at <=15% roll, NEVER TT/AJo/KQo
    expect(evaluatePreflopAllInDefense({ ...deepBase, holeCards: ['Jh', 'Jd'], persona: 'rookie', botLp: 1000, roll: 0.14 })).toBe(true);
    expect(evaluatePreflopAllInDefense({ ...deepBase, holeCards: ['Jh', 'Jd'], persona: 'rookie', botLp: 1000, roll: 0.16 })).toBe(false);
    expect(evaluatePreflopAllInDefense({ ...deepBase, holeCards: ['Qd', 'Ad'], persona: 'rookie', botLp: 1000, roll: 0.10 })).toBe(true);
    expect(evaluatePreflopAllInDefense({ ...deepBase, holeCards: ['Th', 'Td'], persona: 'rookie', botLp: 980, roll: 0.01 })).toBe(false);
    expect(evaluatePreflopAllInDefense({ ...deepBase, holeCards: ['As', 'Jc'], persona: 'rookie', botLp: 980, roll: 0.01 })).toBe(false);
    expect(evaluatePreflopAllInDefense({ ...deepBase, holeCards: ['Ks', 'Qc'], persona: 'rookie', botLp: 980, roll: 0.01 })).toBe(false);

    // 3. [B] Middle stack (15 < bb < 25): TT+, AQs+, AK (+ shark 99/AQo slight exception)
    const midBase = {
      aiRemainingChips: 800,
      aiCurrentBet: 0,
      raiserTotalBet: 800,
      bigBlind: 40, // 20 BB effective
      pot: 860,
      botLp: 1300,
      roll: 0.25,
    };
    expect(evaluatePreflopAllInDefense({ ...midBase, holeCards: ['Th', 'Ts'], persona: 'regular' })).toBe(true);
    expect(evaluatePreflopAllInDefense({ ...midBase, holeCards: ['Qs', 'As'], persona: 'tag' })).toBe(true);
    expect(evaluatePreflopAllInDefense({ ...midBase, holeCards: ['9h', '9s'], persona: 'regular' })).toBe(false);
    expect(evaluatePreflopAllInDefense({ ...midBase, holeCards: ['9h', '9s'], persona: 'shark', roll: 0.25 })).toBe(true);
    expect(evaluatePreflopAllInDefense({ ...midBase, holeCards: ['Ad', 'Qc'], persona: 'shark', roll: 0.25 })).toBe(true);
    expect(evaluatePreflopAllInDefense({ ...midBase, holeCards: ['8h', '8s'], persona: 'shark', roll: 0.01 })).toBe(false);

    // 4. [C] Short stack (10 < bb <= 15: 77+, ATs+, AJo+, KQs; <= 10BB: 66+, A9s+, ATo+, KJs+, QJs)
    const short12 = {
      aiRemainingChips: 960,
      aiCurrentBet: 0,
      raiserTotalBet: 960,
      bigBlind: 80, // 12 BB effective
      pot: 1080,
      persona: 'regular' as const,
    };
    expect(evaluatePreflopAllInDefense({ ...short12, holeCards: ['7s', '7d'] })).toBe(true);
    expect(evaluatePreflopAllInDefense({ ...short12, holeCards: ['Ts', 'As'] })).toBe(true);
    expect(evaluatePreflopAllInDefense({ ...short12, holeCards: ['Qs', 'Ks'] })).toBe(true);
    expect(evaluatePreflopAllInDefense({ ...short12, holeCards: ['6s', '6d'] })).toBe(false);
    expect(evaluatePreflopAllInDefense({ ...short12, holeCards: ['As', 'Tc'] })).toBe(false);

    const short8 = {
      aiRemainingChips: 800,
      aiCurrentBet: 0,
      raiserTotalBet: 800,
      bigBlind: 100, // 8 BB effective
      pot: 950,
      persona: 'regular' as const,
    };
    expect(evaluatePreflopAllInDefense({ ...short8, holeCards: ['6s', '6d'] })).toBe(true);
    expect(evaluatePreflopAllInDefense({ ...short8, holeCards: ['9h', 'Ah'] })).toBe(true);
    expect(evaluatePreflopAllInDefense({ ...short8, holeCards: ['Jd', 'Qd'] })).toBe(true);
    expect(evaluatePreflopAllInDefense({ ...short8, holeCards: ['5s', '5d'] })).toBe(false);

    // 5. Pot-committed exception (>= 50% of total stack already in pot)
    expect(
      evaluatePreflopAllInDefense({
        holeCards: ['8d', '8c'],
        aiRemainingChips: 450,
        aiCurrentBet: 550, // 55% already committed
        raiserTotalBet: 1000,
        bigBlind: 10,
        pot: 1550,
        persona: 'tag',
      }),
    ).toBe(true);

    // 6. Precision-tuned shove-farming counter:
    //    - 2 consecutive 20BB+ shoves OR 3+ 15BB+ shoves in 8 hands
    //    - Aggressive/Balanced capped strictly at 99+, AJs+, AQo+; Tight (`tag`) keeps JJ+, AK
    expect(
      evaluatePreflopAllInDefense({
        ...deepBase,
        holeCards: ['9s', '9d'],
        persona: 'regular',
        consecutive20BbShoves: 1, // NOT enough yet!
      }),
    ).toBe(false);
    expect(
      evaluatePreflopAllInDefense({
        ...deepBase,
        holeCards: ['9s', '9d'],
        persona: 'regular',
        consecutive20BbShoves: 2, // Triggered -> 99+ calls!
      }),
    ).toBe(true);
    expect(
      evaluatePreflopAllInDefense({
        ...deepBase,
        holeCards: ['Js', 'As'],
        persona: 'shark',
        recent15BbShovesIn8Hands: 3, // Triggered -> AJs+ calls!
      }),
    ).toBe(true);
    expect(
      evaluatePreflopAllInDefense({
        ...deepBase,
        holeCards: ['8s', '8d'], // Strictly below 99+ cap -> STILL folds!
        persona: 'shark',
        consecutive20BbShoves: 4,
      }),
    ).toBe(false);
    expect(
      evaluatePreflopAllInDefense({
        ...deepBase,
        holeCards: ['Ts', 'Td'], // Tight AI strictly stays JJ+, AK!
        persona: 'tag',
        consecutive20BbShoves: 4,
      }),
    ).toBe(false);
    expect(
      evaluatePreflopAllInDefense({
        ...deepBase,
        holeCards: ['Js', 'Jd'],
        persona: 'tag',
        consecutive20BbShoves: 2,
      }),
    ).toBe(true);

    // 7. Multiway hard override: ignores shove-farming completely -> QQ+, AK (>15BB) / TT+, AQ+ (<=15BB)
    expect(
      evaluatePreflopAllInDefense({
        ...deepBase,
        holeCards: ['Js', 'Jd'],
        persona: 'shark',
        consecutive20BbShoves: 5,
        isMultiway: true,
      }),
    ).toBe(false);
    expect(
      evaluatePreflopAllInDefense({
        ...deepBase,
        holeCards: ['Qs', 'Qd'],
        persona: 'shark',
        consecutive20BbShoves: 5,
        isMultiway: true,
      }),
    ).toBe(true);
    expect(
      evaluatePreflopAllInDefense({
        ...short12,
        holeCards: ['9s', '9d'],
        isMultiway: true,
      }),
    ).toBe(false);
    expect(
      evaluatePreflopAllInDefense({
        ...short12,
        holeCards: ['Ts', 'Td'],
        isMultiway: true,
      }),
    ).toBe(true);
  });

  it('enforces Step 3-10.4 Priority #1 hard early-exit guard, Hand 1 / BB pot-committed safety & 1-line log', () => {
    const personas = ['rookie', 'regular', 'tag', 'shark'] as const;

    // 1. Hand 1 (BB=10, stack=1000, BB posted 10 -> potCommitted MUST be false):
    //    J5o MUST fold 100% across every persona, LP band, card order, roll, and even farming trigger
    for (const persona of personas) {
      for (const holeCards of [
        ['Js', '5d'],
        ['5d', 'Js'],
      ] as const) {
        const res = decidePreflopAllInGuard({
          seatIndex: 2,
          handNumber: 1,
          holeCards,
          aiRemainingChips: 990,
          aiCurrentBet: 10, // Posted 1BB on Hand 1 -> 10 / 1000 = 1% (NOT pot-committed!)
          raiserTotalBet: 1000,
          raiserIsAllIn: true,
          bigBlind: 10,
          pot: 1015,
          persona,
          botLp: 964,
          consecutive20BbShoves: 5,
          roll: 0.001,
        });
        expect(res.triggered).toBe(true);
        expect(res.potCommitted).toBe(false);
        expect(res.effectiveBB).toBe(100);
        expect(res.action).toBe('fold');
        expect(res.log).toBe(
          '[AI-PreflopAllIn] seat=2 hand=1 effectiveBB=100 potCommitted=false multiway=false farmingTriggered=true decision=fold',
        );
      }
    }

    // 2. Non-all-in massive 15BB+ preflop jam on deep stack (e.g. 200BB stack facing 50BB raise = 25% stack)
    //    MUST enter hard guard and fold J5o instead of leaking to loose persona pot-odds call!
    const deepOverbet = decidePreflopAllInGuard({
      seatIndex: 5,
      handNumber: 1,
      holeCards: ['Js', '5d'],
      aiRemainingChips: 2000,
      aiCurrentBet: 0,
      raiserTotalBet: 500, // 50BB non-all-in raise (<60% of 2000, >=15BB)
      raiserIsAllIn: false,
      bigBlind: 10,
      pot: 515,
      persona: 'rookie',
      botLp: 964,
      roll: 0.01,
    });
    expect(deepOverbet.triggered).toBe(true);
    expect(deepOverbet.effectiveBB).toBe(50);
    expect(deepOverbet.action).toBe('fold');

    // 3. Normal 3BB preflop open (30 chips) MUST NOT trigger all-in defense line
    const normalOpen = decidePreflopAllInGuard({
      seatIndex: 3,
      handNumber: 1,
      holeCards: ['Js', '5d'],
      aiRemainingChips: 990,
      aiCurrentBet: 10,
      raiserTotalBet: 30,
      raiserIsAllIn: false,
      bigBlind: 10,
      pot: 45,
      persona: 'rookie',
    });
    expect(normalOpen.triggered).toBe(false);
    expect(normalOpen.action).toBeNull();
    expect(normalOpen.log).toBeNull();

    // 4. Missing/zero bigBlind or raiserTotalBet on Hand 1 falls back to deep stack (NEVER <=5BB call!)
    expect(
      evaluatePreflopAllInDefense({
        holeCards: ['Js', '5d'],
        aiRemainingChips: 1000,
        aiCurrentBet: 0,
        raiserTotalBet: 0,
        bigBlind: 0,
        pot: 1015,
        persona: 'rookie',
        botLp: 950,
        roll: 0.001,
      }),
    ).toBe(false);
  });
});
