import { describe, expect, it } from 'vitest';
import {
  advanceIceHeartSniperState,
  BADGE_BY_ID,
  filterNewlyUnlockedBadgesForPlayer,
  formatBadgeCollectionCount,
  formatBadgeMiniLabel,
  formatBadgePopoverRecord,
  formatRankedStandingLabel,
  getBadgeDisplayProgressValue,
  getNextWeeklySettlementCountdown,
  getTierFromLp,
  getTierProgress,
  isEligibleForFirstRankedBadge,
  isPlayerSelfForfeitOrAfk,
  isTopHalfFinish,
  isWeeklyBadgeActive,
  OFFICIAL_BADGES,
  resolveIceHeartHudTransition,
  TIER_BANDS,
} from '../constants/badges';
import { evaluateHand } from './poker';
import {
  evaluateRankedHandBadgeEvents,
  type HandActionEvent,
} from '../../supabase/functions/_shared/badges.ts';

describe('Step 3-5 Final: 18 Official Badges, Trump Card Tiers & Formatting', () => {
  it('defines exactly 18 official badges (4 common, 5 rare, 7 epic, 2 legendary)', () => {
    expect(OFFICIAL_BADGES).toHaveLength(18);
    const counts = { common: 0, rare: 0, epic: 0, legendary: 0 };
    const modeCounts = { milestone: 0, cumulative: 0, best_record: 0, weekly: 0 };
    for (const b of OFFICIAL_BADGES) {
      counts[b.rarity] += 1;
      modeCounts[b.displayMode] += 1;
      expect(BADGE_BY_ID[b.id]).toBe(b);
      expect(b.theme.accentColor).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(b.theme.secondaryColor).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(b.theme.pillBg).toBeTruthy();
      expect(b.theme.pillBorder).toBeTruthy();
      expect(b.theme.glowColor).toBeTruthy();
    }
    expect(counts).toEqual({ common: 4, rare: 5, epic: 7, legendary: 2 });
    expect(modeCounts).toEqual({ milestone: 2, cumulative: 14, best_record: 1, weekly: 1 });
  });

  it('enforces Top-Half cut metadata & copy on the exact 8 skill badges (including reworked ice_heart)', () => {
    const expectedTopHalfIds = [
      'bluff_master',
      'ice_heart',
      'allin_winner_10',
      'table_reaper',
      'hero_call',
      'hero_fold',
      'seven_two_curse',
      'river_miracle',
    ].sort();

    const actualTopHalf = OFFICIAL_BADGES.filter((b) => b.requiresTopHalf);
    expect(actualTopHalf.map((b) => b.id).sort()).toEqual(expectedTopHalfIds);
    for (const b of actualTopHalf) {
      expect(b.description).toContain('순방');
    }
    expect(BADGE_BY_ID.ice_heart.description).toBe(
      '프리플랍 3연속 폴드 후, 바로 다음 참여 핸드에서 승리 (공식 랭크전 순방 시 인정)',
    );

    // Verify Top-Half cutoff math: 6p -> <=3, 4p -> <=2, 2p -> 1
    expect(isTopHalfFinish(3, 6)).toBe(true);
    expect(isTopHalfFinish(4, 6)).toBe(false);
    expect(isTopHalfFinish(2, 4)).toBe(true);
    expect(isTopHalfFinish(3, 4)).toBe(false);
    expect(isTopHalfFinish(1, 2)).toBe(true);
    expect(isTopHalfFinish(2, 2)).toBe(false);
  });

  it('tracks reworked ice_heart sniper state (3 preflop folds -> win next played hand, BB Walk immune)', () => {
    let state = { consecutivePreflopFolds: 0, snipeCount: 0 };

    // Hands 1..3: 3 consecutive deliberate preflop folds
    for (let i = 0; i < 3; i++) {
      state = advanceIceHeartSniperState(state, {
        settlementType: 'showdown',
        communityCardCount: 5,
        isFolded: true,
        foldedDeliberatelyPreflop: true,
        hasActed: true,
        wonPot: false,
      });
    }
    expect(state).toEqual({ consecutivePreflopFolds: 3, snipeCount: 0 });

    // Hand 4: BB Walk (everyone folds to BB, BB never acted, 0 board cards) -> streak preserved, NO snipe credit!
    state = advanceIceHeartSniperState(state, {
      settlementType: 'fold_win',
      communityCardCount: 0,
      isFolded: false,
      foldedDeliberatelyPreflop: false,
      hasActed: false,
      wonPot: true,
    });
    expect(state).toEqual({ consecutivePreflopFolds: 3, snipeCount: 0 });

    // Hand 5: Participates (raises preflop & forces fold) and WINS pot -> snipe +1, streak resets to 0!
    state = advanceIceHeartSniperState(state, {
      settlementType: 'fold_win',
      communityCardCount: 0,
      isFolded: false,
      foldedDeliberatelyPreflop: false,
      hasActed: true,
      wonPot: true,
    });
    expect(state).toEqual({ consecutivePreflopFolds: 0, snipeCount: 1 });

    // Hands 6..8: 3 more preflop folds, then Hand 9 participates (sees flop) and loses -> NO snipe, streak resets to 0!
    for (let i = 0; i < 3; i++) {
      state = advanceIceHeartSniperState(state, {
        settlementType: 'fold_win',
        communityCardCount: 3,
        isFolded: true,
        foldedDeliberatelyPreflop: true,
        hasActed: true,
        wonPot: false,
      });
    }
    expect(state.consecutivePreflopFolds).toBe(3);

    state = advanceIceHeartSniperState(state, {
      settlementType: 'fold_win',
      communityCardCount: 3,
      isFolded: true, // folded on Flop (NOT preflop!)
      foldedDeliberatelyPreflop: false,
      hasActed: true,
      wonPot: false,
    });
    expect(state).toEqual({ consecutivePreflopFolds: 0, snipeCount: 1 });

    // Hands 10..12: 3 preflop folds, then Hand 13 raises preflop (VPIP) and folds to a 3-bet -> resets streak to 0!
    for (let i = 0; i < 3; i++) {
      state = advanceIceHeartSniperState(state, {
        settlementType: 'showdown',
        communityCardCount: 5,
        isFolded: true,
        foldedDeliberatelyPreflop: true,
        hasActed: true,
        wonPot: false,
      });
    }
    expect(state.consecutivePreflopFolds).toBe(3);

    state = advanceIceHeartSniperState(state, {
      settlementType: 'fold_win',
      communityCardCount: 0,
      isFolded: true,
      vpipPreflop: true,
      foldedDeliberatelyPreflop: true,
      hasActed: true,
      wonPot: false,
    });
    expect(state).toEqual({ consecutivePreflopFolds: 0, snipeCount: 1 });
  });

  it('classifies personal Ice Heart HUD transitions cleanly (BB Walk steady, snipe toast, loss fade-out, F5 reload safe)', () => {
    const fold0 = { consecutive_preflop_folds: 0, ice_heart_snipe_count: 0, is_armed: false };
    const fold2 = { consecutive_preflop_folds: 2, ice_heart_snipe_count: 0, is_armed: false };
    const armed3 = { consecutive_preflop_folds: 3, ice_heart_snipe_count: 0, is_armed: true };
    const armed4 = { consecutive_preflop_folds: 4, ice_heart_snipe_count: 0, is_armed: true };
    const sniped1 = { consecutive_preflop_folds: 0, ice_heart_snipe_count: 1, is_armed: false };

    // Non-ranked or offline rooms ALWAYS suppress HUD events
    expect(resolveIceHeartHudTransition(fold2, armed3, false)).toBe('none');
    expect(resolveIceHeartHudTransition(armed3, sniped1, false)).toBe('none');

    // Initial hydration (mount / F5 reload): never fires a false snipe toast or spurious transition
    expect(resolveIceHeartHudTransition(null, armed3, true)).toBe('none');
    expect(resolveIceHeartHudTransition(null, sniped1, true)).toBe('none');

    // 1~2 folds stay silent/hidden
    expect(resolveIceHeartHudTransition(fold0, fold2, true)).toBe('none');

    // Crossing to 3 consecutive folds arms the pill with a 1-shot pulse
    expect(resolveIceHeartHudTransition(fold2, armed3, true)).toBe('armed');

    // BB Walk (3 -> 3) or 4th preflop fold (3 -> 4) keeps pill steady with NO re-pulse or flicker
    expect(resolveIceHeartHudTransition(armed3, armed3, true)).toBe('none');
    expect(resolveIceHeartHudTransition(armed3, armed4, true)).toBe('none');

    // Armed -> participated and WON pot -> fires 3s snipe success toast!
    expect(resolveIceHeartHudTransition(armed3, sniped1, true)).toBe('snipe_success');

    // Direct snipe_count increase (0 -> 1 or 1 -> 2) ALWAYS fires toast even if prev.is_armed was false
    const sniped2 = { consecutive_preflop_folds: 0, ice_heart_snipe_count: 2, is_armed: false };
    expect(resolveIceHeartHudTransition(fold2, sniped1, true)).toBe('snipe_success');
    expect(resolveIceHeartHudTransition(sniped1, sniped2, true)).toBe('snipe_success');

    // Armed -> participated and LOST pot -> silent fade-out (NO toast)
    expect(resolveIceHeartHudTransition(armed3, fold0, true)).toBe('disarmed_fade');
  });

  it('maps LP boundaries accurately to all 6 trump card tiers', () => {
    expect(getTierFromLp(0).key).toBe('ten');
    expect(getTierFromLp(949).key).toBe('ten');
    expect(getTierFromLp(950).key).toBe('jack');
    expect(getTierFromLp(1099).key).toBe('jack');
    expect(getTierFromLp(1100).key).toBe('queen');
    expect(getTierFromLp(1249).key).toBe('queen');
    expect(getTierFromLp(1250).key).toBe('king');
    expect(getTierFromLp(1399).key).toBe('king');
    expect(getTierFromLp(1400).key).toBe('ace');
    expect(getTierFromLp(1599).key).toBe('ace');
    expect(getTierFromLp(1600).key).toBe('royal');
    expect(getTierFromLp(2450).key).toBe('royal');

    // Verify TIER_BANDS single source of truth & getTierProgress promotion math
    expect(TIER_BANDS).toHaveLength(6);
    const p1055 = getTierProgress(1055);
    expect(p1055.currentTier.key).toBe('jack');
    expect(p1055.nextTier?.key).toBe('queen');
    expect(p1055.lpToNext).toBe(45);
    expect(p1055.progressPercent).toBe(70);
    expect(p1055.label).toBe('다음 티어 Q (1,100 LP)까지 45 LP');

    const pRoyal = getTierProgress(1720);
    expect(pRoyal.isMaxTier).toBe(true);
    expect(pRoyal.progressPercent).toBe(100);
    expect(pRoyal.label).toBe('최고 티어 달성 · ♛ Royal');
  });

  it('formats 1+-game overall standing & percentile with solo-pool safeguard', () => {
    // 0 games
    expect(
      formatRankedStandingLabel({
        ranked_games_played: 0,
        my_rank: null,
        total_ranked_players: 120,
        top_percent: null,
      }),
    ).toEqual({
      text: '랭크전 1판 완료 시 순위·상위 % 공개',
      isRanked: false,
      hasPercentile: false,
    });

    // Solo pool (1 player total) -> never displays awkward '상위 100.0%'
    expect(
      formatRankedStandingLabel({
        ranked_games_played: 1,
        my_rank: 1,
        total_ranked_players: 1,
        top_percent: 100,
      }),
    ).toEqual({
      text: '전체 1위',
      isRanked: true,
      hasPercentile: false,
    });

    // Multi-player pool -> full rank + top % to 1 decimal place
    expect(
      formatRankedStandingLabel({
        ranked_games_played: 3,
        my_rank: 42,
        total_ranked_players: 228,
        top_percent: 18.4,
      }),
    ).toEqual({
      text: '전체 42위 · 상위 18.4%',
      isRanked: true,
      hasPercentile: true,
    });
  });

  it('formats compressed table mini labels for all 4 display modes', () => {
    const now = new Date('2027-01-12T00:00:00Z').getTime();

    // Milestones: NO number
    expect(formatBadgeMiniLabel('first_ranked', { count: 1 }, now)).toBe('아레나 입문자');
    expect(formatBadgeMiniLabel('first_win', { count: 3 }, now)).toBe('첫 트로피');

    // Cumulative (14): `name · N` (games_20 uses `N판`)
    expect(formatBadgeMiniLabel('bluff_master', { count: 24 }, now)).toBe('블러핑 장인 · 24');
    expect(formatBadgeMiniLabel('official_badbeat', { count: 19 }, now)).toBe('공식 억까 · 19');
    expect(formatBadgeMiniLabel('games_20', { count: 142 }, now)).toBe('테이블 단골 · 142판');

    // Best record (`win_streak_3`): `연승 가도 · N연승`
    expect(formatBadgeMiniLabel('win_streak_3', { count: 5 }, now)).toBe('연승 가도 · 5연승');

    // Weekly Top 100: active shows short week, expired returns null
    expect(
      formatBadgeMiniLabel(
        'weekly_top_100',
        { active: true, week_label_short: '1월 2주', expires_at: '2027-01-17T15:00:00Z' },
        now,
      ),
    ).toBe('1월 2주 Top 100');
    expect(
      formatBadgeMiniLabel(
        'weekly_top_100',
        { active: false, week_label_short: '1월 2주', expires_at: '2027-01-17T15:00:00Z' },
        now,
      ),
    ).toBeNull();
  });

  it('formats popover & collection record text for all 4 display modes', () => {
    const iso = '2027-01-14T06:00:00.000Z';

    expect(formatBadgePopoverRecord('bluff_master', { count: 24 }, iso)).toBe(
      '누적 24회 달성 (최초 2027.01.14)',
    );
    expect(formatBadgePopoverRecord('games_20', { count: 142 }, iso)).toBe(
      '누적 142판 완주 (최초 2027.01.14)',
    );
    expect(formatBadgePopoverRecord('win_streak_3', { count: 5 }, iso)).toBe(
      '공식 랭크전 최고 5연속 1위 우승',
    );
    expect(
      formatBadgePopoverRecord(
        'weekly_top_100',
        { week_label_full: '2027년 1월 2주차', rank: 14, total_weeks: 3 },
        iso,
      ),
    ).toBe('2027년 1월 2주차 Top 100 (14위) · 총 3회 입상');
    expect(formatBadgePopoverRecord('first_win', {}, iso)).toBe('2027.01.14 획득');

    expect(formatBadgeCollectionCount('bluff_master', { count: 24 })).toBe('누적 24회');
    expect(formatBadgeCollectionCount('games_20', { count: 142 })).toBe('누적 142판');
    expect(formatBadgeCollectionCount('win_streak_3', { count: 5 })).toBe('최고 5연승');
    expect(formatBadgeCollectionCount('first_ranked', {})).toBe('달성 완료');
  });

  it('verifies weekly_top_100 active & expires_at guard', () => {
    const now = new Date('2027-01-12T00:00:00Z').getTime();
    expect(
      isWeeklyBadgeActive({ active: true, expires_at: '2027-01-17T15:00:00Z' }, now),
    ).toBe(true);
    expect(
      isWeeklyBadgeActive({ active: true, expires_at: '2027-01-11T15:00:00Z' }, now),
    ).toBe(false);
    expect(
      isWeeklyBadgeActive({ active: false, expires_at: '2027-01-17T15:00:00Z' }, now),
    ).toBe(false);
    expect(isWeeklyBadgeActive(null, now)).toBe(false);
  });

  it('calculates exact KST Monday 00:00 countdown across weekday & Sunday boundary', () => {
    const sundayNightUtc = new Date('2027-01-10T13:30:00Z').getTime();
    const cd = getNextWeeklySettlementCountdown(sundayNightUtc);
    expect(cd.days).toBe(0);
    expect(cd.hours).toBe(1);
    expect(cd.minutes).toBe(30);
    expect(cd.nextSettlementAt.toISOString()).toBe('2027-01-10T15:00:00.000Z');

    const exactMondayKst = new Date('2027-01-10T15:00:00Z').getTime();
    const cdNext = getNextWeeklySettlementCountdown(exactMondayKst);
    expect(cdNext.days).toBe(7);
    expect(cdNext.hours).toBe(0);
    expect(cdNext.minutes).toBe(0);
  });

  it('excludes first_ranked unlock & completion count on self-forfeit / AFK while keeping normal endings eligible (Step 4-8)', () => {
    const normalParticipant = {
      is_bot: false,
      is_forfeited: false,
      is_sitting_out: false,
      has_left: false,
    };
    const explicitForfeit = {
      is_bot: false,
      is_forfeited: true,
      is_sitting_out: true,
      has_left: true,
    };
    const afkSitOutLoser = {
      is_bot: false,
      is_forfeited: false,
      is_sitting_out: true,
      has_left: false,
    };
    const leftPlayer = {
      is_bot: false,
      is_forfeited: false,
      is_sitting_out: false,
      has_left: true,
    };
    const aiBot = {
      is_bot: true,
      is_forfeited: false,
      is_sitting_out: false,
      has_left: false,
    };

    // Normal win, 1~2 hand normal all-in bust, and opponent-AFK forfeit win all have all 3 flags false
    expect(isPlayerSelfForfeitOrAfk(normalParticipant)).toBe(false);
    expect(isEligibleForFirstRankedBadge(normalParticipant)).toBe(true);
    expect(
      filterNewlyUnlockedBadgesForPlayer(['first_ranked', 'first_win'], normalParticipant),
    ).toEqual(['first_ranked', 'first_win']);

    // Self-forfeit / AFK / left players are strictly excluded from `first_ranked`
    expect(isPlayerSelfForfeitOrAfk(explicitForfeit)).toBe(true);
    expect(isEligibleForFirstRankedBadge(explicitForfeit)).toBe(false);
    expect(
      filterNewlyUnlockedBadgesForPlayer(['first_ranked', 'games_20'], explicitForfeit),
    ).toEqual(['games_20']);

    expect(isPlayerSelfForfeitOrAfk(afkSitOutLoser)).toBe(true);
    expect(isEligibleForFirstRankedBadge(afkSitOutLoser)).toBe(false);
    expect(filterNewlyUnlockedBadgesForPlayer(['first_ranked'], afkSitOutLoser)).toEqual([]);

    expect(isPlayerSelfForfeitOrAfk(leftPlayer)).toBe(true);
    expect(isEligibleForFirstRankedBadge(leftPlayer)).toBe(false);
    expect(isEligibleForFirstRankedBadge(aiBot)).toBe(false);

    // BadgeCollectionModal progress must NOT leak `profile.games_played = 1` from a forfeited game into `first_ranked`
    expect(
      getBadgeDisplayProgressValue('first_ranked', {
        ownedBadgeIds: new Set<string>(),
        progressMap: new Map<string, number>(),
        profile: { games_played: 1, first_place_count: 0, current_win_streak: 0 },
      }),
    ).toBe(0);

    // Once earned (owned or server progress = 1), `first_ranked` displays 1 / 1 cleanly
    expect(
      getBadgeDisplayProgressValue('first_ranked', {
        ownedBadgeIds: new Set<string>(['first_ranked']),
        progressMap: new Map<string, number>(),
        profile: { games_played: 1, first_place_count: 0, current_win_streak: 0 },
      }),
    ).toBe(1);
    expect(
      getBadgeDisplayProgressValue('first_ranked', {
        ownedBadgeIds: new Set<string>(),
        progressMap: new Map<string, number>([['first_ranked', 1]]),
        profile: { games_played: 1, first_place_count: 0, current_win_streak: 0 },
      }),
    ).toBe(1);
  });
});

describe('Step 3-5 Final: Zero-Trust Server Per-Hand Badge Evaluator', () => {
  const playersBase = [
    { id: 'p1', user_id: 'u1', is_bot: false, chips: 900, is_all_in: false, is_eliminated: false },
    { id: 'p2', user_id: 'u2', is_bot: false, chips: 900, is_all_in: false, is_eliminated: false },
  ];

  it('awards bluff_master on Turn/River fold-win when bettor had <= One Pair and folded opponent held stronger hand', () => {
    // Board on Turn: Kh 9d 4c 2s. p1 holds 7s 2d (One Pair of 2s, rank=1) and bets;
    // p2 holds Kd Qc (Top Pair of Kings, stronger!) and deliberately folds.
    const actions: HandActionEvent[] = [
      {
        id: 1,
        street: 'turn',
        actor_player_id: 'p1',
        action_type: 'bet_or_raise',
        amount: 120,
        pot_before: 100,
        facing_aggressor_player_id: null,
        is_forced: false,
      },
      {
        id: 2,
        street: 'turn',
        actor_player_id: 'p2',
        action_type: 'fold',
        amount: 120,
        pot_before: 220,
        facing_aggressor_player_id: 'p1',
        is_forced: false,
      },
    ];

    const events = evaluateRankedHandBadgeEvents({
      handNumber: 1,
      settlementType: 'fold_win',
      communityCards: ['Kh', '9d', '4c', '2s'],
      allInBeforeRiver: false,
      players: playersBase,
      holeCardsByPlayerId: new Map([
        ['p1', ['7s', '2d']],
        ['p2', ['Kd', 'Qc']],
      ]),
      evaluatedHandsByPlayerId: {},
      handActionEvents: actions,
      potResults: [
        {
          potIndex: 0,
          potName: '메인 팟',
          potAmount: 100,
          eligibleUserIds: ['p1'],
          winnerUserIds: ['p1'],
          winningHandName: null,
          payouts: { p1: 100 },
        },
      ],
      payouts: { p1: 100 },
      totalReturns: { p1: 220 },
    });

    expect(events).toEqual([{ playerId: 'p1', bluff_master: 1 }]);
  });

  it('awards hero_call on River when winner calls >= 50% pot bet with One Pair or weaker', () => {
    const board = ['Kd', '8h', '5c', '3s', '2d'];
    const h1 = evaluateHand(['Ah', '8s', ...board]); // One Pair of 8s (rank = 1)
    const h2 = evaluateHand(['Qc', 'Js', ...board]); // High Card (bluff)
    const actions: HandActionEvent[] = [
      {
        id: 10,
        street: 'river',
        actor_player_id: 'p2',
        action_type: 'bet_or_raise',
        amount: 100, // Exact 50% of 200 pre-bet pot!
        pot_before: 200,
        facing_aggressor_player_id: null,
        is_forced: false,
      },
      {
        id: 11,
        street: 'river',
        actor_player_id: 'p1',
        action_type: 'call',
        amount: 100,
        pot_before: 300,
        facing_aggressor_player_id: 'p2',
        is_forced: false,
      },
    ];

    const events = evaluateRankedHandBadgeEvents({
      handNumber: 1,
      settlementType: 'showdown',
      communityCards: board,
      allInBeforeRiver: false,
      players: playersBase,
      holeCardsByPlayerId: new Map([
        ['p1', ['Ah', '8s']],
        ['p2', ['Qc', 'Js']],
      ]),
      evaluatedHandsByPlayerId: { p1: h1, p2: h2 },
      handActionEvents: actions,
      potResults: [
        {
          potIndex: 0,
          potName: '메인 팟',
          potAmount: 400,
          eligibleUserIds: ['p1', 'p2'],
          winnerUserIds: ['p1'],
          winningHandName: h1.name,
          payouts: { p1: 400 },
        },
      ],
      payouts: { p1: 400 },
      totalReturns: { p1: 400 },
    });

    expect(events).toEqual([{ playerId: 'p1', hero_call: 1 }]);
  });

  it('awards hero_fold on River when human folds Two Pair+ against a strictly stronger bettor hand', () => {
    // Board: Ks Qh 9d 4c 2s. p1 bets Trips (9s 9c), p2 folds Two Pair (Kd Qd).
    const board = ['Ks', 'Qh', '9d', '4c', '2s'];
    const actions: HandActionEvent[] = [
      {
        id: 20,
        street: 'river',
        actor_player_id: 'p1',
        action_type: 'bet_or_raise',
        amount: 150,
        pot_before: 180,
        facing_aggressor_player_id: null,
        is_forced: false,
      },
      {
        id: 21,
        street: 'river',
        actor_player_id: 'p2',
        action_type: 'fold',
        amount: 150,
        pot_before: 330,
        facing_aggressor_player_id: 'p1',
        is_forced: false,
      },
    ];

    const events = evaluateRankedHandBadgeEvents({
      handNumber: 1,
      settlementType: 'fold_win',
      communityCards: board,
      allInBeforeRiver: false,
      players: playersBase,
      holeCardsByPlayerId: new Map([
        ['p1', ['9s', '9c']],
        ['p2', ['Kd', 'Qd']],
      ]),
      evaluatedHandsByPlayerId: {},
      handActionEvents: actions,
      potResults: [
        {
          potIndex: 0,
          potName: '메인 팟',
          potAmount: 180,
          eligibleUserIds: ['p1'],
          winnerUserIds: ['p1'],
          winningHandName: null,
          payouts: { p1: 180 },
        },
      ],
      payouts: { p1: 180 },
      totalReturns: { p1: 330 },
    });

    // p1 had Trips (NOT <= One Pair, so NO bluff_master), p2 folded Two Pair facing Trips -> hero_fold!
    expect(events).toEqual([{ playerId: 'p2', hero_fold: 1 }]);
  });

  it('awards BOTH river_miracle (winner) and official_badbeat (loser) on pre-river all-in river suckout', () => {
    // All-in before river. Board: Ah Kd 7c 2s | River: Qh
    // On Turn (Ah Kd 7c 2s): p2 (As Ad, Trips Aces) is strictly ahead of p1 (Qs Qc, Pair of Queens).
    // On River (Qh): p1 makes Full House / wait — let's make p1 win with Straight (Js Ts -> Broadway on Qh)!
    const board = ['Ah', 'Kd', '7c', '2s', 'Qh'];
    const h1 = evaluateHand(['Jc', 'Td', ...board]); // Broadway Straight on River (behind at Turn!)
    const h2 = evaluateHand(['As', 'Ac', ...board]); // Trips Aces (ahead at Turn, beaten on River!)

    const allInPlayers = [
      { id: 'p1', user_id: 'u1', is_bot: false, chips: 0, is_all_in: true, is_eliminated: false },
      { id: 'p2', user_id: 'u2', is_bot: false, chips: 0, is_all_in: true, is_eliminated: false },
    ];

    const events = evaluateRankedHandBadgeEvents({
      handNumber: 1,
      settlementType: 'showdown',
      communityCards: board,
      allInBeforeRiver: true,
      players: allInPlayers,
      holeCardsByPlayerId: new Map([
        ['p1', ['Jc', 'Td']],
        ['p2', ['As', 'Ac']],
      ]),
      evaluatedHandsByPlayerId: { p1: h1, p2: h2 },
      handActionEvents: [],
      potResults: [
        {
          potIndex: 0,
          potName: '메인 팟',
          potAmount: 2000,
          eligibleUserIds: ['p1', 'p2'],
          winnerUserIds: ['p1'],
          winningHandName: h1.name,
          payouts: { p1: 2000 },
        },
      ],
      payouts: { p1: 2000 },
      totalReturns: { p1: 2000 },
    });

    const p1Evt = events.find((e) => e.playerId === 'p1');
    const p2Evt = events.find((e) => e.playerId === 'p2');
    expect(p1Evt).toEqual({
      playerId: 'p1',
      allin_winner_10: 1,
      river_miracle: 1,
      bust_kills: 1,
    });
    expect(p2Evt).toEqual({
      playerId: 'p2',
      official_badbeat: 1,
    });
  });

  it('tracks pots_won and AI bot stats ONLY when includeBots is true (friendly room ephemeral awards)', () => {
    const friendlyPlayers = [
      { id: 'h1', user_id: 'u1', is_bot: false, chips: 1000, is_all_in: false, is_eliminated: false },
      { id: 'b1', user_id: null, is_bot: true, chips: 1000, is_all_in: false, is_eliminated: false },
    ];

    const rankedEvents = evaluateRankedHandBadgeEvents({
      handNumber: 1,
      settlementType: 'fold_win',
      communityCards: ['Kh', '9d', '4c'],
      allInBeforeRiver: false,
      includeBots: false,
      players: friendlyPlayers,
      holeCardsByPlayerId: new Map(),
      evaluatedHandsByPlayerId: {},
      handActionEvents: [],
      potResults: [
        {
          potIndex: 0,
          potName: '메인 팟',
          potAmount: 60,
          eligibleUserIds: ['b1'],
          winnerUserIds: ['b1'],
          winningHandName: null,
          payouts: { b1: 60 },
        },
      ],
      payouts: { b1: 60 },
      totalReturns: { b1: 60 },
    });
    expect(rankedEvents).toEqual([]);

    const friendlyEvents = evaluateRankedHandBadgeEvents({
      handNumber: 1,
      settlementType: 'fold_win',
      communityCards: ['Kh', '9d', '4c'],
      allInBeforeRiver: false,
      includeBots: true,
      players: friendlyPlayers,
      holeCardsByPlayerId: new Map(),
      evaluatedHandsByPlayerId: {},
      handActionEvents: [],
      potResults: [
        {
          potIndex: 0,
          potName: '메인 팟',
          potAmount: 60,
          eligibleUserIds: ['b1'],
          winnerUserIds: ['b1'],
          winningHandName: null,
          payouts: { b1: 60 },
        },
      ],
      payouts: { b1: 60 },
      totalReturns: { b1: 60 },
    });
    expect(friendlyEvents).toEqual([{ playerId: 'b1', pots_won: 1 }]);
  });
});
