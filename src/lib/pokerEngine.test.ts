import { describe, expect, it } from 'vitest';
import {
  detectBlindBannerTransition,
  extractBlindTransitionSnapshot,
} from '../components/BlindEventBanner';
import type { Player, Room } from '../types/game';
import { distributePots, evaluateHand } from './poker';
import {
  advanceToNextHand,
  applyPlayerAction,
  BLIND_LEVELS,
  buildPlayerContributions,
  getBlindInfo,
  getBlindInfoFromRoom,
  getNextHandBlindPreview,
  getRoleSeats,
  getSeatOrderByPlayerId,
  resolveShowdown,
  startGame,
} from './pokerEngine';

function makeRoom(overrides: Partial<Room> = {}): Room {
  return {
    id: 'room-1',
    code: 'ABC123',
    host_user_id: 'u0',
    game_mode: 'offline',
    is_ranked: false,
    status: 'waiting',
    hand_number: 0,
    blind_level: 1,
    hands_in_blind_level: 0,
    blind_up_reason: null,
    previous_blind_level: null,
    blind_up_hand_number: null,
    is_final_turbo: false,
    final_turbo_triggered_at: null,
    street: 'preflop',
    pot: 0,
    current_bet: 0,
    min_raise: 10,
    dealer_seat: 0,
    current_turn_seat: null,
    last_aggressor_seat: null,
    last_action_text: '',
    community_cards: [],
    turn_timer_seconds: null,
    turn_deadline_at: null,
    solo_active_hands: 0,
    finish_reason: null,
    lp_settled: false,
    lp_settled_at: null,
    session_awards: null,
    version: 0,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function makePlayers(count: number): Player[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `p${i}`,
    room_id: 'room-1',
    user_id: `u${i}`,
    nickname: `Player${i}`,
    seat_index: i,
    chips: 1000,
    hand_start_chips: 1000,
    current_bet: 0,
    total_hand_bet: 0,
    is_folded: false,
    is_all_in: false,
    has_acted: false,
    is_eliminated: false,
    finish_rank: null,
    consecutive_timeouts: 0,
    is_sitting_out: false,
    has_left: false,
    is_bot: false,
    bot_style: null,
    lp_before: null,
    lp_delta: null,
    lp_after: null,
    joined_at: new Date().toISOString(),
  }));
}

describe('pokerEngine', () => {
  it('increases blinds through all 8 levels every 8 completed hands and caps safely at 200/400', () => {
    expect(BLIND_LEVELS.map((b) => `${b.sb}/${b.bb}`)).toEqual([
      '5/10',
      '10/20',
      '15/30',
      '25/50',
      '50/100',
      '80/160',
      '120/240',
      '200/400',
    ]);
    expect(getBlindInfo(1)).toMatchObject({ level: 1, sb: 5, bb: 10, handInLevel: 1, handsRemaining: 8, isMaxLevel: false });
    expect(getBlindInfo(8)).toMatchObject({ level: 1, sb: 5, bb: 10, handInLevel: 8, handsRemaining: 1, isMaxLevel: false });
    expect(getBlindInfo(9)).toMatchObject({ level: 2, sb: 10, bb: 20, handInLevel: 1, isMaxLevel: false });
    expect(getBlindInfo(17)).toMatchObject({ level: 3, sb: 15, bb: 30, handInLevel: 1, isMaxLevel: false });
    expect(getBlindInfo(25)).toMatchObject({ level: 4, sb: 25, bb: 50, handInLevel: 1, isMaxLevel: false });
    expect(getBlindInfo(33)).toMatchObject({ level: 5, sb: 50, bb: 100, handInLevel: 1, isMaxLevel: false });
    expect(getBlindInfo(41)).toMatchObject({ level: 6, sb: 80, bb: 160, handInLevel: 1, isMaxLevel: false });
    expect(getBlindInfo(49)).toMatchObject({ level: 7, sb: 120, bb: 240, handInLevel: 1, isMaxLevel: false });
    expect(getBlindInfo(57)).toMatchObject({ level: 8, sb: 200, bb: 400, handInLevel: 1, isMaxLevel: true });
    expect(getBlindInfo(99)).toMatchObject({ level: 8, sb: 200, bb: 400, isMaxLevel: true });
  });

  it('triggers elimination instant +1 blind-up and resets hand counter (no back-to-back double-up on Hand 8)', () => {
    // 4 survivors on Hand 7 of Level 1 (5/10), 1 player busts -> immediately Level 2 (10/20), counter reset to 1
    const room = makeRoom({
      status: 'playing',
      hand_number: 7,
      blind_level: 1,
      hands_in_blind_level: 7,
      street: 'showdown',
      pot: 1000,
      dealer_seat: 0,
      current_turn_seat: null,
    });
    const players = makePlayers(4);
    players[0].chips = 2000;
    players[1].chips = 1000;
    players[2].chips = 1000;
    players[3].chips = 0; // busted on Hand 7

    const afterElim = resolveShowdown(room, players, ['p0']);
    expect(afterElim.room.hand_number).toBe(8);
    expect(afterElim.room.blind_level).toBe(2);
    expect(afterElim.room.hands_in_blind_level).toBe(1);
    expect(afterElim.room.blind_up_reason).toBe('elimination');
    expect(afterElim.room.previous_blind_level).toBe(1);
    expect(afterElim.room.is_final_turbo).toBe(false);
    expect(afterElim.room.pot).toBe(30); // 10/20 posted immediately

    // Next hand (Hand 8 -> Hand 9) with NO elimination must stay Level 2 (NO consecutive bump!)
    const nextHand = advanceToNextHand(
      { ...afterElim.room, street: 'showdown', pot: 0 },
      afterElim.players,
    );
    expect(nextHand.room.hand_number).toBe(9);
    expect(nextHand.room.blind_level).toBe(2);
    expect(nextHand.room.hands_in_blind_level).toBe(2);
    expect(nextHand.room.pot).toBe(30);
  });

  it('caps simultaneous multi-player bust to strictly +1 blind level per hand', () => {
    const room = makeRoom({
      status: 'playing',
      hand_number: 4,
      blind_level: 2,
      hands_in_blind_level: 4,
      street: 'showdown',
      pot: 2000,
      dealer_seat: 0,
      current_turn_seat: null,
    });
    const players = makePlayers(5);
    players[0].chips = 2000;
    players[1].chips = 1500;
    players[2].chips = 1500;
    players[3].chips = 0; // bust #1
    players[4].chips = 0; // bust #2

    const afterDoubleBust = resolveShowdown(room, players, ['p0']);
    expect(afterDoubleBust.room.blind_level).toBe(3); // 10/20 -> 15/30 (strictly +1, never +2!)
    expect(afterDoubleBust.room.previous_blind_level).toBe(2);
    expect(afterDoubleBust.room.hands_in_blind_level).toBe(1);
    expect(afterDoubleBust.room.pot).toBe(45); // 15 + 30
  });

  it('activates Final Turbo (5-hand cycle) on 3 -> 2 transition and respects 2-player start without center banner', () => {
    // Case A: 3 -> 2 elimination triggers Final Turbo + elimination instant +1 blind-up
    const room3 = makeRoom({
      status: 'playing',
      hand_number: 10,
      blind_level: 3,
      hands_in_blind_level: 2,
      is_final_turbo: false,
      final_turbo_triggered_at: null,
      street: 'showdown',
      pot: 500,
      dealer_seat: 0,
      current_turn_seat: null,
    });
    const players3 = makePlayers(3);
    players3[0].chips = 2000;
    players3[1].chips = 1000;
    players3[2].chips = 0;

    const huState = resolveShowdown(room3, players3, ['p0']);
    expect(huState.room.blind_level).toBe(4); // 15/30 -> 25/50
    expect(huState.room.hands_in_blind_level).toBe(1);
    expect(huState.room.is_final_turbo).toBe(true);
    expect(huState.room.final_turbo_triggered_at).toBeTruthy();
    expect(getBlindInfoFromRoom(huState.room, 2)).toMatchObject({
      level: 4,
      sb: 25,
      bb: 50,
      handsPerLevel: 5,
      handsRemaining: 5,
      isFinalTurbo: true,
    });

    // After 5 completed hands in Final Turbo (hands_in_blind_level = 5), next hand bumps to Level 5 (50/100)
    const turboBump = advanceToNextHand(
      { ...huState.room, hands_in_blind_level: 5, street: 'showdown', pot: 0 },
      huState.players,
    );
    expect(turboBump.room.blind_level).toBe(5);
    expect(turboBump.room.hands_in_blind_level).toBe(1);
    expect(turboBump.room.blind_up_reason).toBe('hands');
    expect(turboBump.room.pot).toBe(150); // 50 + 100

    // Case B: 2-player start immediately uses 5-hand cycle, with final_turbo_triggered_at = null (NO center banner)
    const start2 = startGame(makeRoom(), makePlayers(2));
    expect(start2.room.is_final_turbo).toBe(true);
    expect(start2.room.final_turbo_triggered_at).toBeNull();
    expect(getBlindInfoFromRoom(start2.room, 2)).toMatchObject({
      level: 1,
      sb: 5,
      bb: 10,
      handsPerLevel: 5,
      handsRemaining: 5,
      isFinalTurbo: true,
    });

    // Case C: MAX Level 8 (200/400) never exceeds level 8 even on eliminations or 5-hand boundaries
    const maxRoom = makeRoom({
      status: 'playing',
      hand_number: 50,
      blind_level: 8,
      hands_in_blind_level: 5,
      is_final_turbo: true,
      street: 'showdown',
      pot: 0,
      dealer_seat: 0,
    });
    const maxPlayers = makePlayers(2);
    maxPlayers[0].chips = 3000;
    maxPlayers[1].chips = 3000;
    const afterMax = advanceToNextHand(maxRoom, maxPlayers);
    expect(afterMax.room.blind_level).toBe(8);
    expect(afterMax.room.pot).toBe(600); // 200 + 400
  });

  it('deduplicates center banners (Final Turbo suppresses elimination on 3->2, no replay on reload, accurate previews)', () => {
    const base = makeRoom({
      id: 'room-banner',
      status: 'playing',
      hand_number: 12,
      blind_level: 3,
      hands_in_blind_level: 3,
      is_final_turbo: false,
      final_turbo_triggered_at: null,
    });
    const snapBase = extractBlindTransitionSnapshot(base);

    // 1) Initial mount / reload -> null
    expect(detectBlindBannerTransition(null, snapBase)).toBeNull();

    // 2) 4 -> 3 elimination -> crimson elimination banner
    const after4to3 = extractBlindTransitionSnapshot({
      ...base,
      blind_level: 4,
      hands_in_blind_level: 0,
      blind_up_reason: 'elimination',
      previous_blind_level: 3,
      blind_up_hand_number: 12,
    });
    expect(detectBlindBannerTransition(snapBase, after4to3)).toEqual({
      kind: 'elimination',
      prevLabel: '15/30',
      nextLabel: '25/50',
    });

    // 3) 3 -> 2 transition (BOTH elimination blind-up AND Final Turbo triggered) -> ONLY Final Turbo!
    const after3to2 = extractBlindTransitionSnapshot({
      ...base,
      blind_level: 5,
      hands_in_blind_level: 0,
      blind_up_reason: 'elimination',
      previous_blind_level: 4,
      blind_up_hand_number: 14,
      is_final_turbo: true,
      final_turbo_triggered_at: '2026-12-31T06:00:00.000Z',
    });
    expect(detectBlindBannerTransition(after4to3, after3to2)).toEqual({
      kind: 'final_turbo',
      prevLabel: '25/50',
      nextLabel: '50/100',
    });

    // 4) 3 -> 2 transition when already at MAX Level 8 (200/400) -> Final Turbo with prevLabel: null
    const maxBefore = extractBlindTransitionSnapshot({
      ...base,
      blind_level: 8,
      is_final_turbo: false,
      final_turbo_triggered_at: null,
    });
    const maxAfter = extractBlindTransitionSnapshot({
      ...base,
      blind_level: 8,
      is_final_turbo: true,
      final_turbo_triggered_at: '2026-12-31T06:05:00.000Z',
    });
    expect(detectBlindBannerTransition(maxBefore, maxAfter)).toEqual({
      kind: 'final_turbo',
      prevLabel: null,
      nextLabel: '200/400',
    });

    // 5) Next-hand blind preview handles elimination reset (hands_in_blind_level = 0) & 5-hand Final Turbo boundary
    expect(
      getNextHandBlindPreview(
        {
          ...base,
          blind_level: 4,
          hands_in_blind_level: 0,
          blind_up_reason: 'elimination',
          previous_blind_level: 3,
        },
        3,
      ),
    ).toEqual({
      isBlindUpNext: true,
      nextBlind: { level: 4, sb: 25, bb: 50 },
      reason: 'elimination',
    });

    expect(
      getNextHandBlindPreview(
        {
          ...base,
          blind_level: 5,
          hands_in_blind_level: 5,
          blind_up_reason: null,
          is_final_turbo: true,
        },
        2,
      ),
    ).toEqual({
      isBlindUpNext: true,
      nextBlind: { level: 6, sb: 80, bb: 160 },
      reason: 'hands',
    });
  });

  it('gives BB an option in preflop when everyone limps', () => {
    // 3 players: seat 0 = BTN, seat 1 = SB (5), seat 2 = BB (10), UTG = seat 0
    let state = startGame(makeRoom(), makePlayers(3));
    expect(state.room.dealer_seat).toBe(0);
    expect(state.room.current_turn_seat).toBe(0);
    expect(state.room.pot).toBe(15);

    // BTN limps (calls 10)
    state = applyPlayerAction(state.room, state.players, 'u0', 'call');
    expect(state.room.current_turn_seat).toBe(1);

    // SB completes (calls 5 more -> 10)
    state = applyPlayerAction(state.room, state.players, 'u1', 'call');
    // Must STILL be preflop and BB's turn for option!
    expect(state.room.street).toBe('preflop');
    expect(state.room.current_turn_seat).toBe(2);

    // BB checks option -> advances to flop, SB (seat 1) acts first
    state = applyPlayerAction(state.room, state.players, 'u2', 'check');
    expect(state.room.street).toBe('flop');
    expect(state.room.current_turn_seat).toBe(1);
    expect(state.room.pot).toBe(30);
  });

  it('enforces heads-up blind reversal (BTN=SB acts first preflop, BB acts first postflop)', () => {
    // 2 players: seat 0 = BTN/SB (5), seat 1 = BB (10)
    let state = startGame(makeRoom(), makePlayers(2));
    const roles = getRoleSeats(state.players, state.room.dealer_seat);
    expect(roles).toEqual({ dealerSeat: 0, sbSeat: 0, bbSeat: 1, isHeadsUp: true });

    // Preflop: BTN/SB (seat 0) acts first
    expect(state.room.current_turn_seat).toBe(0);

    // BTN/SB calls 10 -> BB (seat 1) gets option
    state = applyPlayerAction(state.room, state.players, 'u0', 'call');
    expect(state.room.street).toBe('preflop');
    expect(state.room.current_turn_seat).toBe(1);

    // BB checks -> Flop: BB (seat 1) acts FIRST postflop!
    state = applyPlayerAction(state.room, state.players, 'u1', 'check');
    expect(state.room.street).toBe('flop');
    expect(state.room.current_turn_seat).toBe(1);
  });

  it('auto-awards pot and advances hand when all others fold', () => {
    let state = startGame(makeRoom(), makePlayers(3));
    // seat 0 folds
    state = applyPlayerAction(state.room, state.players, 'u0', 'fold');
    // seat 1 (SB) folds -> seat 2 (BB) wins 15 chips automatically, hand 2 starts!
    state = applyPlayerAction(state.room, state.players, 'u1', 'fold');

    expect(state.room.hand_number).toBe(2);
    expect(state.room.dealer_seat).toBe(1);
    // In hand 1: p0 had 1000, p1 lost 5 (995), p2 gained 5 (1005)
    // Hand 2 blinds: dealer=1, SB=2 (posts 5), BB=0 (posts 10)
    const p0 = state.players.find((p) => p.seat_index === 0)!;
    const p1 = state.players.find((p) => p.seat_index === 1)!;
    const p2 = state.players.find((p) => p.seat_index === 2)!;
    expect(p0.hand_start_chips).toBe(1000);
    expect(p1.hand_start_chips).toBe(995);
    expect(p2.hand_start_chips).toBe(1005);
  });

  it('breaks simultaneous elimination ties by hand_start_chips and supports shared ranks', () => {
    const room = makeRoom({
      status: 'playing',
      hand_number: 5,
      street: 'showdown',
      pot: 1000,
      dealer_seat: 0,
      current_turn_seat: null,
    });

    const players = makePlayers(4);
    // p0 survived with chips
    players[0].chips = 2000;
    players[0].hand_start_chips = 2200;
    // p1, p2, p3 all went all-in and lost (chips = 0), with different/equal hand_start_chips
    players[1].chips = 0;
    players[1].hand_start_chips = 400; // higher -> rank 2
    players[2].chips = 0;
    players[2].hand_start_chips = 200; // tied -> rank 3
    players[3].chips = 0;
    players[3].hand_start_chips = 200; // tied -> rank 3

    const finalState = resolveShowdown(room, players, ['p0']);
    expect(finalState.room.status).toBe('finished');

    const p0 = finalState.players.find((p) => p.id === 'p0')!;
    const p1 = finalState.players.find((p) => p.id === 'p1')!;
    const p2 = finalState.players.find((p) => p.id === 'p2')!;
    const p3 = finalState.players.find((p) => p.id === 'p3')!;

    expect(p0.finish_rank).toBe(1);
    expect(p1.finish_rank).toBe(2);
    expect(p2.finish_rank).toBe(3);
    expect(p3.finish_rank).toBe(3);
  });

  it('settles mixed human + AI bot (user_id: null) 6-Max showdown and side pots by player.id', () => {
    const mixedPlayers: Player[] = makePlayers(6).map((p, idx) =>
      idx === 0
        ? { ...p, id: 'human-p0', user_id: 'auth-human-0', nickname: '민수', is_bot: false }
        : {
            ...p,
            id: `bot-p${idx}`,
            user_id: null,
            nickname: `봇 ${idx}`,
            is_bot: true,
            bot_style: idx % 3 === 0 ? 'tight' : idx % 3 === 1 ? 'balanced' : 'aggressive',
          },
    );

    // Seat 0 (BTN, human): all-in 250
    // Seat 1 (SB, bot-1): folded 5
    // Seat 2 (BB, bot-2): folded 10
    // Seat 3 (UTG, bot-3): all-in 100 (wins Main Pot with Flush!)
    // Seat 4 (HJ, bot-4): all-in 400 (loses Side Pot 1 to human, wins Side Pot 2 vs bot-5)
    // Seat 5 (CO, bot-5): bet 550 (150 uncalled refund, loses showdown)
    mixedPlayers[0].total_hand_bet = 250;
    mixedPlayers[0].chips = 0;
    mixedPlayers[0].is_all_in = true;

    mixedPlayers[1].total_hand_bet = 5;
    mixedPlayers[1].is_folded = true;

    mixedPlayers[2].total_hand_bet = 10;
    mixedPlayers[2].is_folded = true;

    mixedPlayers[3].total_hand_bet = 100;
    mixedPlayers[3].chips = 0;
    mixedPlayers[3].is_all_in = true;

    mixedPlayers[4].total_hand_bet = 400;
    mixedPlayers[4].chips = 0;
    mixedPlayers[4].is_all_in = true;

    mixedPlayers[5].total_hand_bet = 550;
    mixedPlayers[5].chips = 450;

    const contributions = buildPlayerContributions(mixedPlayers);
    // Every contribution must have a non-empty player.id even when user_id is null
    expect(contributions.every((c) => typeof c.userId === 'string' && c.userId.length > 0)).toBe(
      true,
    );

    const seatOrder = getSeatOrderByPlayerId(mixedPlayers, 0);
    expect(seatOrder).toEqual(['bot-p1', 'bot-p2', 'bot-p3', 'bot-p4', 'bot-p5', 'human-p0']);

    const board = ['Ah', '9h', '4h', 'Kd', '2c'];
    const dist = distributePots({
      contributions,
      handsByUserId: {
        'bot-p3': evaluateHand(['Kh', 'Qh', ...board]), // Ace-high Flush (1st) -> Main Pot 415
        'human-p0': evaluateHand(['As', 'Ad', ...board]), // Trips A (2nd) -> Side Pot 1 (450)
        'bot-p4': evaluateHand(['Ks', 'Kc', ...board]), // Trips K (3rd) -> Side Pot 2 (300)
        'bot-p5': evaluateHand(['Qs', 'Qd', ...board]), // One Pair Q (4th) -> 150 uncalled only
      },
      seatOrderFromLeftOfButton: seatOrder,
    });

    expect(dist.potResults).toHaveLength(3);
    expect(dist.payouts).toEqual({
      'bot-p3': 415,
      'human-p0': 450,
      'bot-p4': 300,
    });
    expect(dist.uncalledRefunds).toEqual({ 'bot-p5': 150 });
    expect(dist.totalReturns).toEqual({
      'bot-p3': 415,
      'human-p0': 450,
      'bot-p4': 300,
      'bot-p5': 150,
    });
  });

  it('handles mixed human + AI bot (user_id: null) fold-win and odd-chip split cleanly', () => {
    const players: Player[] = [
      { ...makePlayers(1)[0], id: 'human-p0', user_id: 'auth-u0', nickname: '민수', seat_index: 0, total_hand_bet: 50 },
      { ...makePlayers(1)[0], id: 'bot-p1', user_id: null, is_bot: true, bot_style: 'tight', nickname: '봇 알파', seat_index: 1, total_hand_bet: 50 },
      { ...makePlayers(1)[0], id: 'bot-p2', user_id: null, is_bot: true, bot_style: 'aggressive', nickname: '봇 베타', seat_index: 2, total_hand_bet: 5, is_folded: true },
    ];

    const board = ['As', 'Kh', 'Qd', 'Jc', 'Ts']; // Board straight -> exact split between human & bot-p1
    const seatOrder = getSeatOrderByPlayerId(players, 0); // dealer=0 -> left-of-button: bot-p1, bot-p2, human-p0
    const dist = distributePots({
      contributions: buildPlayerContributions(players),
      handsByUserId: {
        'human-p0': evaluateHand(['2c', '3d', ...board]),
        'bot-p1': evaluateHand(['4c', '5d', ...board]),
      },
      seatOrderFromLeftOfButton: seatOrder,
    });

    // Pot = 105 -> odd chip goes clockwise from left of button -> bot-p1 gets 53, human-p0 gets 52
    expect(dist.payouts).toEqual({ 'bot-p1': 53, 'human-p0': 52 });
    expect(dist.totalReturns).toEqual({ 'bot-p1': 53, 'human-p0': 52 });
  });
});
