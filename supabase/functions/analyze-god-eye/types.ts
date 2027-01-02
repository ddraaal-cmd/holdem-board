import type {
  ActionTimelineEntry,
  PlayerSnapshotEntry,
  TablePos,
  TelemetryAction,
  TelemetryStreet,
  WinnerEntry,
} from '../_shared/matchHandLog.ts';

export type GodEyeCategoryCode =
  | 'BLUFF_SHOCK'
  | 'HERO_FOLD'
  | 'ICE_HEART_SNIPE'
  | 'ALLIN_CLASH'
  | 'COOLER_REVERSAL'
  | 'BIG_POT';

export type GodEyeReportStatus = 'generating' | 'ready' | 'fallback';

export type GodEyeAudioStatus = 'pending' | 'generating' | 'ready' | 'unavailable';

export type GodEyeFallbackReason = 'RATE_LIMITED' | 'TIMEOUT' | 'UNAVAILABLE';

export interface MatchHandLogDbRow {
  id?: number;
  room_id: string;
  hand_no: number;
  is_bb_walk: boolean;
  is_showdown: boolean;
  has_human_participation: boolean;
  pot_size: number | string;
  small_blind: number;
  big_blind: number;
  board_cards: string[];
  winners: WinnerEntry[];
  ice_heart_snipe_seats: number[];
  players_snapshot: PlayerSnapshotEntry[];
  actions_timeline: ActionTimelineEntry[];
}

export interface RoomPlayerStandingInput {
  user_id?: string | null;
  seat_index: number;
  nickname: string;
  is_bot: boolean;
  chips?: number | null;
  starting_chips?: number | null;
  chip_delta?: number | null;
  finish_rank: number | null;
  lp_delta: number | null;
}

export interface GodEyeFocusPlayer {
  seat: number;
  nickname: string;
}

export interface GodEyeMatchSummaryPlayer {
  seat: number;
  user_id?: string | null;
  nickname: string;
  is_bot: boolean;
  final_rank: number | null;
  lp_delta: number | null;
  starting_chips?: number | null;
  final_chips?: number | null;
  chip_delta?: number | null;
}

export interface GodEyeMatchSummary {
  room_id: string;
  match_type: 'ranked' | 'friendly';
  total_hands: number;
  valid_hands: number;
  biggest_pot_hand_no: number | null;
  focus_player?: GodEyeFocusPlayer | null;
  players: GodEyeMatchSummaryPlayer[];
}

export interface GodEyeHighlightHero {
  seat: number;
  nickname: string;
  is_bot: boolean;
  table_pos: TablePos;
  hole_cards: string[];
  final_hand_name: string | null;
  chip_delta: number;
}

export interface GodEyeHighlightVillain {
  seat: number;
  nickname: string;
  is_bot: boolean;
  table_pos: TablePos;
  hole_cards: string[];
  final_hand_name: string | null;
  folded_street: TelemetryStreet | null;
}

export interface GodEyePeelTarget {
  seat: number;
  nickname: string;
  hole_cards: string[];
  final_hand_name: string | null;
  was_hidden_in_game: boolean;
  role_label: string;
}

export interface GodEyeKeyAction {
  street: TelemetryStreet;
  seat: number;
  nickname: string;
  action: TelemetryAction;
  amount: number;
  pot_ratio_pct: number;
  is_all_in: boolean;
}

export interface GodEyeHighlightFact {
  highlight_id: string;
  is_bonus: boolean;
  requester_participated?: boolean;
  hand_no: number;
  category_code: GodEyeCategoryCode;
  drama_score: number;
  pot_size: number;
  big_blind: number;
  pot_in_bb: number;
  is_showdown: boolean;
  board_cards: string[];
  hero: GodEyeHighlightHero;
  villain: GodEyeHighlightVillain | null;
  peel_targets: GodEyePeelTarget[];
  key_actions: GodEyeKeyAction[];
  winners: Array<{ seat: number; nickname: string }>;
  ice_heart_snipe_seats: number[];
}

export interface GodEyeFactsJson {
  match_summary: GodEyeMatchSummary;
  highlights: GodEyeHighlightFact[];
}

export interface GodEyeAiHighlight {
  highlight_id: string;
  witty_title: string;
  spoiler_teaser: string;
  commentary: string;
  mvp_reaction: string;
}

export interface GodEyeAiJson {
  match_headline: string;
  match_one_liner: string;
  highlights: GodEyeAiHighlight[];
  is_fallback?: boolean;
  fallback_reason?: GodEyeFallbackReason;
}

export interface ConsumeGodEyeAccessResult {
  ok: boolean;
  status?: 'already_unlocked' | 'unlocked';
  charged?: boolean;
  source?: 'daily_free' | 'ticket';
  error?: string;
  valid_hand_count?: number;
  daily_free_limit?: number;
  daily_free_used?: number;
  daily_free_remaining?: number;
  stored_tickets?: number;
  next_reset_at?: string;
}

export interface MatchGodEyeReportRow {
  room_id: string;
  user_id?: string;
  status: GodEyeReportStatus;
  facts_json: GodEyeFactsJson;
  ai_json: GodEyeAiJson | null;
  model_used: string | null;
  retry_count: number;
  started_at: string | null;
  completed_at: string | null;
  updated_at?: string | null;
  audio_status?: GodEyeAudioStatus | null;
  audio_paths?: Record<string, string> | null;
}
