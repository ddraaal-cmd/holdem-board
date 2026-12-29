import { describe, expect, it } from 'vitest';
import type { Player, Room } from '../types/game';
import { distributePots, evaluateHand } from './poker';
import {
  applyPlayerAction,
  buildPlayerContributions,
  getBlindInfo,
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
  it('increases blinds every 8 completed hands', () => {
    expect(getBlindInfo(1)).toMatchObject({ sb: 5, bb: 10, handInLevel: 1 });
    expect(getBlindInfo(8)).toMatchObject({ sb: 5, bb: 10, handInLevel: 8 });
    expect(getBlindInfo(9)).toMatchObject({ sb: 10, bb: 20, handInLevel: 1 });
    expect(getBlindInfo(17)).toMatchObject({ sb: 20, bb: 40, handInLevel: 1 });
    expect(getBlindInfo(25)).toMatchObject({ sb: 40, bb: 80, handInLevel: 1 });
    expect(getBlindInfo(33)).toMatchObject({ sb: 50, bb: 100, handInLevel: 1 });
    expect(getBlindInfo(41)).toMatchObject({ sb: 100, bb: 200, handInLevel: 1, isMaxLevel: true });
    expect(getBlindInfo(60)).toMatchObject({ sb: 100, bb: 200, isMaxLevel: true });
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
