import { describe, expect, it } from 'vitest';
import type { Player, PlayerHoleCards, Room } from '../types/game';
import {
  computeFoldWinSettlement,
  computeShowdownSettlement,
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
    joined_at: new Date().toISOString(),
  }));
}

describe('Step 2-3: Online Showdown Service & Integration', () => {
  it('computes seatOrderFromLeftOfButton accurately for 4-player and heads-up', () => {
    const p4 = makePlayers(4);
    expect(getSeatOrderFromLeftOfButton(p4, 1)).toEqual(['u2', 'u3', 'u0', 'u1']);
    expect(getSeatOrderFromLeftOfButton(p4, 3)).toEqual(['u0', 'u1', 'u2', 'u3']);

    // Heads-up: dealerSeat=0 (BTN=SB), seat 1 (BB) -> BB must be first, BTN=SB last!
    const p2 = makePlayers(2);
    expect(getSeatOrderFromLeftOfButton(p2, 0)).toEqual(['u1', 'u0']);
    expect(getSeatOrderFromLeftOfButton(p2, 1)).toEqual(['u0', 'u1']);
  });

  it('Scenario A: online fold-win pauses at showdown with total_hand_bet intact and settles without revealing cards', () => {
    let state = startGame(makeOnlineRoom(), makePlayers(3));
    // seat 0 raises to 50
    state = applyPlayerAction(state.room, state.players, 'u0', 'raise', 50);
    // seat 1 (SB, 5) folds
    state = applyPlayerAction(state.room, state.players, 'u1', 'fold');
    // seat 2 (BB, 10) folds -> online mode stops at showdown with pot = 65 intact!
    state = applyPlayerAction(state.room, state.players, 'u2', 'fold');

    expect(state.room.street).toBe('showdown');
    expect(state.room.pot).toBe(65);
    expect(state.room.hand_number).toBe(1);

    const { totalReturns, resultPayload } = computeFoldWinSettlement(state.room, state.players);
    expect(resultPayload.settlementType).toBe('fold_win');
    expect(resultPayload.contenders).toEqual([]); // Cards NEVER revealed!
    // SB=5, BB=10, u0=50 -> matched pot = 25 (5*3 + 5*2), uncalled refund = 40 -> total return = 65
    expect(resultPayload.payouts).toEqual({ u0: 25 });
    expect(resultPayload.uncalledRefunds).toEqual({ u0: 40 });
    expect(totalReturns).toEqual({ u0: 65 });
  });

  it('Scenario B: online showdown evaluates 7-card hands, side pots, odd chips, and excludes folded players', () => {
    const room = makeOnlineRoom({
      status: 'playing',
      hand_number: 3,
      street: 'showdown',
      pot: 101,
      dealer_seat: 0, // BTN = u0 -> left-of-button order: u1, u2, u3, u0
      community_cards: ['As', 'Kh', 'Qd', 'Jc', 'Ts'], // Board straight -> 3-way tie
    });

    const players = makePlayers(4);
    players[0].total_hand_bet = 33;
    players[1].total_hand_bet = 33;
    players[2].total_hand_bet = 33;
    players[3].total_hand_bet = 2;
    players[3].is_folded = true;

    const visibleHoleCards: PlayerHoleCards[] = [
      { room_id: room.id, hand_number: 3, user_id: 'u0', cards: ['2s', '3h'], is_revealed: true },
      { room_id: room.id, hand_number: 3, user_id: 'u1', cards: ['4d', '5c'], is_revealed: true },
      { room_id: room.id, hand_number: 3, user_id: 'u2', cards: ['6s', '7h'], is_revealed: true },
    ];

    const { totalReturns, resultPayload } = computeShowdownSettlement(
      room,
      players,
      visibleHoleCards,
    );

    expect(resultPayload.settlementType).toBe('showdown');
    expect(resultPayload.contenders).toHaveLength(3); // Folded u3 excluded!
    expect(resultPayload.potResults[0].oddChipUserIds).toEqual(['u1', 'u2']);
    expect(totalReturns).toEqual({ u1: 34, u2: 34, u0: 33 });
  });

  it('Scenario C: maps community card count to next all-in runout street and advances next hand with blind-up', () => {
    expect(getNextRunoutStreet(0)).toBe('flop');
    expect(getNextRunoutStreet(3)).toBe('turn');
    expect(getNextRunoutStreet(4)).toBe('river');
    expect(getNextRunoutStreet(5)).toBeNull();

    // Verify hand 8 -> hand 9 triggers blind-up (5/10 -> 10/20) and heads-up BTN=SB
    const room = makeOnlineRoom({
      status: 'playing',
      hand_number: 8,
      street: 'showdown',
      pot: 0,
      dealer_seat: 0,
    });
    const players = makePlayers(2);
    players[0].chips = 1200;
    players[1].chips = 800;

    const next = advanceToNextHand(room, players);
    expect(next.room.hand_number).toBe(9);
    expect(next.room.dealer_seat).toBe(1); // Rotated from 0 -> 1 (BTN=SB in heads-up)
    expect(next.room.pot).toBe(30); // New blind level 10/20!
    expect(next.room.current_turn_seat).toBe(1); // Heads-up preflop: BTN=SB acts first!
    expect(next.players.find((p) => p.seat_index === 1)?.total_hand_bet).toBe(10);
    expect(next.players.find((p) => p.seat_index === 0)?.total_hand_bet).toBe(20);
  });
});
