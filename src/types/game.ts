import type { BadgeMetadata } from '../constants/badges';

export type RoomStatus = 'waiting' | 'playing' | 'finished';

export type GameMode = 'offline' | 'online';

export type Street = 'preflop' | 'flop' | 'turn' | 'river' | 'showdown';

export type CommunityStreet = 'flop' | 'turn' | 'river';

export type ActionType = 'fold' | 'check' | 'call' | 'raise';

export type BlindUpReason = 'hands' | 'elimination';

export type FinishReason =
  | 'normal'
  | 'forfeit_leave'
  | 'forfeit_afk'
  | 'all_inactive'
  | 'humans_eliminated'
  | 'humans_left';

export type BotStyle = 'tight' | 'balanced' | 'aggressive';

export type BotPersona = 'rookie' | 'regular' | 'tag' | 'shark';

export type SessionAwardId =
  | 'bluff_king'
  | 'badbeat_king'
  | 'hero_call_king'
  | 'god_intuition'
  | 'human_phoenix'
  | 'seven_two_maniac'
  | 'table_reaper'
  | 'allin_beast'
  | 'chip_predator';

export interface SessionAward {
  awardId: SessionAwardId;
  title: string;
  playerId: string;
  nickname: string;
  isBot?: boolean;
  count: number;
  detail: string;
}

export interface Room {
  id: string;
  code: string;
  host_user_id: string;
  game_mode: GameMode;
  is_ranked: boolean;
  status: RoomStatus;
  hand_number: number;
  blind_level: number;
  hands_in_blind_level: number;
  blind_up_reason: BlindUpReason | null;
  previous_blind_level: number | null;
  blind_up_hand_number: number | null;
  is_final_turbo: boolean;
  final_turbo_triggered_at: string | null;
  street: Street;
  pot: number;
  current_bet: number;
  min_raise: number;
  dealer_seat: number;
  current_turn_seat: number | null;
  last_aggressor_seat: number | null;
  last_action_text: string;
  community_cards: string[];
  turn_timer_seconds: number | null;
  turn_deadline_at: string | null;
  solo_active_hands: number;
  finish_reason: FinishReason | null;
  lp_settled: boolean;
  lp_settled_at: string | null;
  session_awards: SessionAward[] | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface PlayerHoleCards {
  room_id: string;
  hand_number: number;
  player_id: string;
  user_id: string | null;
  cards: string[];
  is_revealed: boolean;
}

export type SettlementType = 'fold_win' | 'showdown';

export interface ShowdownContenderSummary {
  playerId?: string;
  userId: string;
  nickname: string;
  cards: string[];
  handRank: number;
  handName: string;
  bestFive: string[];
  score: number;
}

export interface SettlementPotSummary {
  potIndex: number;
  potName: string;
  potAmount: number;
  eligibleUserIds: string[];
  winnerUserIds: string[];
  winningHandName: string | null;
  payouts: Record<string, number>;
  oddChipUserIds: string[];
}

export interface HandSettlementPayload {
  settlementType: SettlementType;
  communityCards: string[];
  contenders: ShowdownContenderSummary[];
  potResults: SettlementPotSummary[];
  payouts: Record<string, number>;
  uncalledRefunds: Record<string, number>;
  totalReturns: Record<string, number>;
  summaryText: string;
}

export interface HandSettlementRecord {
  room_id: string;
  hand_number: number;
  settlement_type: SettlementType;
  result_json: HandSettlementPayload;
  created_at: string;
}

export interface Player {
  id: string;
  room_id: string;
  user_id: string | null;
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
  is_forfeited?: boolean;
  lp_settled?: boolean;
  finish_rank: number | null;
  consecutive_timeouts: number;
  is_sitting_out: boolean;
  has_left: boolean;
  is_bot: boolean;
  bot_style: BotStyle | null;
  bot_lp: number | null;
  bot_persona: BotPersona | null;
  bot_badge_id: string | null;
  bot_badge_count: number | null;
  lp_before: number | null;
  lp_base_delta: number | null;
  lp_elo_delta: number | null;
  lp_shield_applied: boolean;
  lp_table_avg: number | null;
  lp_delta: number | null;
  lp_after: number | null;
  newly_unlocked_badges?: string[];
  earned_god_eye_ticket?: boolean;
  god_eye_ticket_capped?: boolean;
  joined_at: string;
}

export interface PlayerProfile {
  user_id: string;
  nickname: string;
  lp: number;
  games_played: number;
  first_place_count: number;
  top3_count: number;
  equipped_badge_id: string | null;
  current_win_streak: number;
  best_win_streak: number;
  god_eye_tickets: number;
  last_first_win_reward_date: string | null;
  ranked_cooldown_until?: string | null;
  nickname_updated_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface UserBadge {
  user_id: string;
  badge_id: string;
  unlocked_at: string;
  metadata: BadgeMetadata;
}

export interface UserBadgeProgress {
  user_id: string;
  badge_id: string;
  current_value: number;
  updated_at: string;
}

export interface LeaderboardEntry {
  rank: number | null;
  user_id: string;
  nickname: string;
  lp: number;
  ranked_games_played: number;
  ranked_wins: number;
  top3_count: number;
  equipped_badge_id: string | null;
  equipped_badge_metadata: BadgeMetadata | null;
  equipped_badge_unlocked_at?: string | null;
}

export interface LeaderboardResponse {
  entries: LeaderboardEntry[];
  my_entry: LeaderboardEntry | null;
  server_now: string;
}

export interface MyRankedStanding {
  lp: number;
  ranked_games_played: number;
  ranked_wins: number;
  my_rank: number | null;
  total_ranked_players: number;
  top_percent: number | null;
}

export interface MyIceHeartStatus {
  consecutive_preflop_folds: number;
  ice_heart_snipe_count: number;
  is_armed: boolean;
}

export interface MatchLpPlayerSettlement {
  player_id: string;
  user_id: string | null;
  nickname: string;
  is_bot: boolean;
  finish_rank: number | null;
  lp_before: number | null;
  base_delta: number | null;
  elo_delta: number | null;
  shield_applied: boolean;
  final_delta: number | null;
  lp_after: number | null;
  table_avg_lp: number | null;
}

export interface RoomPlayerPublicMeta {
  user_id: string;
  nickname: string;
  lp: number;
  games_played: number;
  first_place_count: number;
  top3_count: number;
  equipped_badge_id: string | null;
  equipped_badge_metadata: BadgeMetadata | null;
  equipped_badge_unlocked_at: string | null;
}

export type SocialProvider = 'kakao' | 'google';

export interface AuthAccountState {
  userId: string | null;
  /** True when user is signed in anonymously without any linked social provider */
  isGuest: boolean;
  /** Linked OAuth provider ('kakao' | 'google') or null if anonymous/signed-out */
  linkedProvider: SocialProvider | null;
  /** True when current profile nickname carries a guest `#1234` suffix */
  hasGuestTag: boolean;
}

export interface PromoteLinkedNicknameResult {
  ok: boolean;
  status: 'promoted' | 'conflict' | 'already_promoted' | 'invalid' | 'error';
  nickname?: string;
  attempted_nickname?: string;
  profile?: PlayerProfile | null;
  error?: string;
}

export interface UpdateNicknameResult {
  ok: boolean;
  nickname?: string;
  nickname_updated_at?: string | null;
  profile?: PlayerProfile | null;
  error?: string;
  next_available_at?: string | null;
  server_now?: string | null;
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

export interface ActiveRankedRoomInfo {
  has_active_room: boolean;
  room_id: string | null;
  room_code: string | null;
  room_status?: RoomStatus | null;
  alive_count?: number;
  current_expected_rank?: number | null;
  is_sitting_out?: boolean;
  has_left?: boolean;
  nickname?: string | null;
  ranked_cooldown_until?: string | null;
  server_now?: string | null;
}

export interface ForfeitRankedMatchResult {
  forfeited: boolean;
  already_settled: boolean;
  room_id: string;
  room_finished: boolean;
  final_rank: number | null;
  lp_before: number | null;
  lp_base_delta: number | null;
  lp_elo_delta: number | null;
  lp_shield_applied: boolean;
  lp_delta: number | null;
  lp_after: number | null;
  applied_lp_delta: number | null;
  new_lp: number | null;
  hit_lp_floor: boolean;
  is_early_forfeit: boolean;
  early_forfeit_warning: boolean;
  early_forfeit_count_1h: number;
  cooldown_until: string | null;
  cooldown_minutes: number;
}

export type RankedQueueStatus =
  | 'waiting'
  | 'matched'
  | 'not_in_queue'
  | 'ACTIVE_RANKED_ROOM'
  | 'FORFEIT_COOLDOWN';

export interface RankedQueueResponse {
  status: RankedQueueStatus;
  error?: string | null;
  active_count: number;
  matched_room_id: string | null;
  matched_room_code: string | null;
  wait_seconds: number;
  room_id?: string | null;
  room_code?: string | null;
  alive_count?: number;
  current_expected_rank?: number | null;
  cooldown_until?: string | null;
}
