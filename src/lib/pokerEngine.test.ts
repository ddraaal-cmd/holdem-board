import { describe, expect, it } from 'vitest';
import type { Player, Room } from '../types/game';
import {
  applyPlayerAction,
  getBlindInfo,
  getRoleSeats,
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
});
