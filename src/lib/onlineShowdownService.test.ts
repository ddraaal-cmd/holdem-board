import { describe, expect, it } from 'vitest';
import type { Player, Room } from '../types/game';
import {
  executeOnlineServerSettlement,
  getNextRunoutStreet,
} from './onlineShowdownService';
import {
  advanceToNextHand,
  applyPlayerAction,
  getSeatOrderFromLeftOfButton,
  startGame,
} from './pokerEngine';

function makeOnlineRoom(overrides: Partial<Room> = {}): Room {
  return {
    id: 'room-online',
    code: 'ONL123',
    host_user_id: 'u0',
    game_mode: 'online',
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
    room_id: 'room-online',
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

describe('Step 3-0: Zero-Trust Edge Settlement Boundary & Online Flow', () => {
  it('computes seatOrderFromLeftOfButton accurately for 4-player and heads-up', () => {
    const p4 = makePlayers(4);
    expect(getSeatOrderFromLeftOfButton(p4, 1)).toEqual(['u2', 'u3', 'u0', 'u1']);
    expect(getSeatOrderFromLeftOfButton(p4, 3)).toEqual(['u0', 'u1', 'u2', 'u3']);

    // Heads-up: dealerSeat=0 (BTN=SB), seat 1 (BB) -> BB must be first, BTN=SB last!
    const p2 = makePlayers(2);
    expect(getSeatOrderFromLeftOfButton(p2, 0)).toEqual(['u1', 'u0']);
    expect(getSeatOrderFromLeftOfButton(p2, 1)).toEqual(['u0', 'u1']);
  });

  it('refuses to invoke settle-hand Edge Function in offline mode', async () => {
    const offlineRoom = makeOnlineRoom({ game_mode: 'offline' });
    await expect(executeOnlineServerSettlement(offlineRoom)).rejects.toThrow(
      '오프라인 보드 모드에서는 온라인 정산 서버를 호출할 수 없습니다.',
    );
  });

  it('online fold-win pauses at showdown with pot & total_hand_bet intact for server Edge Function settlement', () => {
    let state = startGame(makeOnlineRoom(), makePlayers(3));
    state = applyPlayerAction(state.room, state.players, 'u0', 'raise', 50);
    state = applyPlayerAction(state.room, state.players, 'u1', 'fold');
    state = applyPlayerAction(state.room, state.players, 'u2', 'fold');

    expect(state.room.street).toBe('showdown');
    expect(state.room.pot).toBe(65);
    expect(state.room.hand_number).toBe(1);
    const totalHandBetSum = state.players.reduce((sum, p) => sum + p.total_hand_bet, 0);
    expect(totalHandBetSum).toBe(65);
  });

  it('maps community card count to next all-in runout street and advances next hand with blind-up', () => {
    expect(getNextRunoutStreet(0)).toBe('flop');
    expect(getNextRunoutStreet(3)).toBe('turn');
    expect(getNextRunoutStreet(4)).toBe('river');
    expect(getNextRunoutStreet(5)).toBeNull();

    const room = makeOnlineRoom({
      status: 'playing',
      hand_number: 8,
      blind_level: 1,
      hands_in_blind_level: 5,
      is_final_turbo: true,
      street: 'showdown',
      pot: 0,
      dealer_seat: 0,
    });
    const players = makePlayers(2);
    players[0].chips = 1200;
    players[1].chips = 800;

    const next = advanceToNextHand(room, players);
    expect(next.room.hand_number).toBe(9);
    expect(next.room.blind_level).toBe(2);
    expect(next.room.hands_in_blind_level).toBe(1);
    expect(next.room.dealer_seat).toBe(1);
    expect(next.room.pot).toBe(30); // New blind level 10/20!
    expect(next.room.current_turn_seat).toBe(1); // Heads-up preflop: BTN=SB acts first!
  });

  it('verifies 6-Max online table blinds (BTN=0, SB=1, BB=2, UTG=3) and clockwise left-of-button order', () => {
    const rankedSixMax = makeOnlineRoom({ is_ranked: true, turn_timer_seconds: 25 });
    const players6 = makePlayers(6);
    const state = startGame(rankedSixMax, players6);

    expect(state.room.hand_number).toBe(1);
    expect(state.room.dealer_seat).toBe(0);
    expect(state.room.current_turn_seat).toBe(3); // UTG acts first in 6-Max preflop
    expect(state.room.pot).toBe(15);
    expect(state.players.find((p) => p.seat_index === 1)?.current_bet).toBe(5);
    expect(state.players.find((p) => p.seat_index === 2)?.current_bet).toBe(10);
    expect(getSeatOrderFromLeftOfButton(state.players, state.room.dealer_seat)).toEqual([
      'u1',
      'u2',
      'u3',
      'u4',
      'u5',
      'u0',
    ]);
  });
});
