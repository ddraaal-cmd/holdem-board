export type RoomStatus = 'waiting' | 'playing' | 'finished';

export type Street = 'preflop' | 'flop' | 'turn' | 'river' | 'showdown';

export type ActionType = 'fold' | 'check' | 'call' | 'raise';

export interface Room {
  id: string;
  code: string;
  host_user_id: string;
  status: RoomStatus;
  hand_number: number;
  street: Street;
  pot: number;
  current_bet: number;
  min_raise: number;
  dealer_seat: number;
  current_turn_seat: number | null;
  last_aggressor_seat: number | null;
  last_action_text: string;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface Player {
  id: string;
  room_id: string;
  user_id: string;
  nickname: string;
  seat_index: number;
  chips: number;
  hand_start_chips: number;
  current_bet: number;
  total_hand_bet: number;
  is_folded: boolean;
  is_all_in: boolean;
  has_acted: boolean;
  is_eliminated: boolean;
  finish_rank: number | null;
  joined_at: string;
}

export interface BlindLevel {
  level: number;
  sb: number;
  bb: number;
}

export interface GameStateSnapshot {
  room: Room;
  players: Player[];
}

export interface StoredSession {
  roomCode: string;
  nickname: string;
  userId: string;
}
