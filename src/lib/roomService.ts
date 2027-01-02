import type { WeeklyBadgeMetadata } from '../constants/badges';
import type {
  ActiveRankedRoomInfo,
  CommunityStreet,
  ForfeitRankedMatchResult,
  GameMode,
  GameStateSnapshot,
  HandSettlementPayload,
  HandSettlementRecord,
  LeaderboardEntry,
  LeaderboardResponse,
  MyIceHeartStatus,
  MyRankedStanding,
  Player,
  PlayerHoleCards,
  PlayerProfile,
  PromoteLinkedNicknameResult,
  RankedQueueResponse,
  Room,
  RoomPlayerPublicMeta,
  SessionAward,
  SocialProvider,
  Street,
  UpdateNicknameResult,
  UserBadge,
  UserBadgeProgress,
} from '../types/game';
import {
  INVALID_ROOM_CODE_MODE_ERROR,
  type JoinRoomExpectedMode,
  validateRoomModeForJoin,
} from './roomAccess';
import {
  clearPendingLinkProvider,
  isIdentityAlreadyExistsError,
  savePendingLinkProvider,
} from '../utils/authHelper';
import {
  type FriendlyTurnTimerSeconds,
  resolveRoomTurnTimerSeconds,
  sanitizeFriendlyTurnTimer,
} from './turnTimer';
import { supabase } from './supabase';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRoomCode(): string {
  let code = '';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  for (let i = 0; i < 6; i++) {
    code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return code;
}

function normalizeRoom(raw: Room): Room {
  const validFinishReason =
    raw.finish_reason === 'normal' ||
    raw.finish_reason === 'forfeit_leave' ||
    raw.finish_reason === 'forfeit_afk' ||
    raw.finish_reason === 'all_inactive' ||
    raw.finish_reason === 'humans_eliminated' ||
    raw.finish_reason === 'humans_left'
      ? raw.finish_reason
      : null;

  const validBlindUpReason =
    raw.blind_up_reason === 'hands' || raw.blind_up_reason === 'elimination'
      ? raw.blind_up_reason
      : null;

  const normalizedGameMode: GameMode = raw.game_mode === 'online' ? 'online' : 'offline';
  const normalizedIsRanked = Boolean(raw.is_ranked);

  return {
    ...raw,
    game_mode: normalizedGameMode,
    is_ranked: normalizedIsRanked,
    blind_level:
      typeof raw.blind_level === 'number' && raw.blind_level >= 1
        ? Math.min(8, Math.floor(raw.blind_level))
        : Math.min(8, Math.floor((Math.max(1, raw.hand_number || 1) - 1) / 8) + 1),
    hands_in_blind_level:
      typeof raw.hands_in_blind_level === 'number' && raw.hands_in_blind_level >= 0
        ? Math.floor(raw.hands_in_blind_level)
        : raw.hand_number > 0
          ? ((raw.hand_number - 1) % 8) + 1
          : 0,
    blind_up_reason: validBlindUpReason,
    previous_blind_level:
      typeof raw.previous_blind_level === 'number' && raw.previous_blind_level >= 1
        ? Math.min(8, Math.floor(raw.previous_blind_level))
        : null,
    blind_up_hand_number:
      typeof raw.blind_up_hand_number === 'number' && raw.blind_up_hand_number >= 1
        ? Math.floor(raw.blind_up_hand_number)
        : null,
    is_final_turbo: Boolean(raw.is_final_turbo),
    final_turbo_triggered_at:
      typeof raw.final_turbo_triggered_at === 'string' ? raw.final_turbo_triggered_at : null,
    community_cards: Array.isArray(raw.community_cards) ? raw.community_cards : [],
    turn_timer_seconds: resolveRoomTurnTimerSeconds({
      game_mode: normalizedGameMode,
      is_ranked: normalizedIsRanked,
      turn_timer_seconds:
        typeof raw.turn_timer_seconds === 'number' ? raw.turn_timer_seconds : null,
    }),
    turn_deadline_at: typeof raw.turn_deadline_at === 'string' ? raw.turn_deadline_at : null,
    solo_active_hands:
      typeof raw.solo_active_hands === 'number' && raw.solo_active_hands >= 0
        ? raw.solo_active_hands
        : 0,
    finish_reason: validFinishReason,
    lp_settled: Boolean(raw.lp_settled),
    lp_settled_at: typeof raw.lp_settled_at === 'string' ? raw.lp_settled_at : null,
    session_awards: Array.isArray(raw.session_awards)
      ? (raw.session_awards.filter(
          (a): a is SessionAward =>
            Boolean(a && typeof a.title === 'string' && typeof a.nickname === 'string'),
        ) as SessionAward[])
      : null,
  };
}

function normalizePlayer(raw: Player): Player {
  const validBotStyle =
    raw.bot_style === 'tight' || raw.bot_style === 'balanced' || raw.bot_style === 'aggressive'
      ? raw.bot_style
      : null;

  const validBotPersona =
    raw.bot_persona === 'rookie' ||
    raw.bot_persona === 'regular' ||
    raw.bot_persona === 'tag' ||
    raw.bot_persona === 'shark'
      ? raw.bot_persona
      : null;

  return {
    ...raw,
    user_id: typeof raw.user_id === 'string' ? raw.user_id : null,
    consecutive_timeouts:
      typeof raw.consecutive_timeouts === 'number' ? raw.consecutive_timeouts : 0,
    is_sitting_out: Boolean(raw.is_sitting_out),
    has_left: Boolean(raw.has_left),
    is_forfeited: Boolean(raw.is_forfeited),
    lp_settled: Boolean(raw.lp_settled),
    is_bot: Boolean(raw.is_bot),
    bot_style: validBotStyle,
    bot_lp: typeof raw.bot_lp === 'number' ? raw.bot_lp : null,
    bot_persona: validBotPersona,
    bot_badge_id: typeof raw.bot_badge_id === 'string' ? raw.bot_badge_id : null,
    bot_badge_count: typeof raw.bot_badge_count === 'number' ? raw.bot_badge_count : null,
    lp_before: typeof raw.lp_before === 'number' ? raw.lp_before : null,
    lp_base_delta: typeof raw.lp_base_delta === 'number' ? raw.lp_base_delta : null,
    lp_elo_delta: typeof raw.lp_elo_delta === 'number' ? raw.lp_elo_delta : null,
    lp_shield_applied: Boolean(raw.lp_shield_applied),
    lp_table_avg: typeof raw.lp_table_avg === 'number' ? raw.lp_table_avg : null,
    lp_delta: typeof raw.lp_delta === 'number' ? raw.lp_delta : null,
    lp_after: typeof raw.lp_after === 'number' ? raw.lp_after : null,
    newly_unlocked_badges: Array.isArray(raw.newly_unlocked_badges)
      ? raw.newly_unlocked_badges.filter((b): b is string => typeof b === 'string')
      : [],
    earned_god_eye_ticket: Boolean(raw.earned_god_eye_ticket),
    god_eye_ticket_capped: Boolean(raw.god_eye_ticket_capped),
  };
}

function requireClient() {
  if (!supabase) {
    throw new Error('Supabase 환경 변수(.env)가 설정되지 않았습니다.');
  }
  return supabase;
}

/**
 * Ensures the user has an active Supabase Anonymous Auth session.
 */
export async function ensureAnonymousAuth(): Promise<string> {
  const client = requireClient();
  const { data: sessionData, error: sessionErr } = await client.auth.getSession();
  if (sessionErr) throw sessionErr;

  if (sessionData.session?.user?.id) {
    return sessionData.session.user.id;
  }

  const { data, error } = await client.auth.signInAnonymously();
  if (error) {
    if (error.message.toLowerCase().includes('anonymous')) {
      throw new Error(
        'Supabase에서 Anonymous Sign-Ins가 비활성화되어 있습니다. Dashboard > Authentication > Providers에서 활성화해 주세요.',
      );
    }
    throw error;
  }

  if (!data.user?.id) {
    throw new Error('익명 로그인에 실패했습니다.');
  }
  return data.user.id;
}

function normalizeProfile(raw: PlayerProfile): PlayerProfile {
  const currentStreak =
    typeof raw.current_win_streak === 'number' && raw.current_win_streak >= 0
      ? raw.current_win_streak
      : 0;
  const bestStreak =
    typeof raw.best_win_streak === 'number' && raw.best_win_streak >= 0
      ? Math.max(raw.best_win_streak, currentStreak)
      : currentStreak;

  return {
    ...raw,
    equipped_badge_id: typeof raw.equipped_badge_id === 'string' ? raw.equipped_badge_id : null,
    current_win_streak: currentStreak,
    best_win_streak: bestStreak,
    god_eye_tickets:
      typeof raw.god_eye_tickets === 'number' && raw.god_eye_tickets >= 0
        ? raw.god_eye_tickets
        : 0,
    last_first_win_reward_date:
      typeof raw.last_first_win_reward_date === 'string' ? raw.last_first_win_reward_date : null,
    ranked_cooldown_until:
      typeof raw.ranked_cooldown_until === 'string' ? raw.ranked_cooldown_until : null,
    nickname_updated_at:
      typeof raw.nickname_updated_at === 'string' ? raw.nickname_updated_at : null,
  };
}

export async function ensurePlayerProfile(nickname: string): Promise<PlayerProfile> {
  const client = requireClient();
  await ensureAnonymousAuth();
  const cleanNick = nickname.trim().slice(0, 20);

  const { data, error } = await client.rpc('ensure_player_profile', {
    p_nickname: cleanNick,
  });

  if (error || !data) {
    throw new Error(mapRpcError(error?.message));
  }

  return normalizeProfile(data as PlayerProfile);
}

export async function createGuestNickname(baseName: string): Promise<UpdateNicknameResult> {
  const client = requireClient();
  await ensureAnonymousAuth();

  const { data, error } = await client.rpc('create_guest_nickname', {
    p_base_name: baseName,
  });

  if (error || !data || typeof data !== 'object') {
    return {
      ok: false,
      error: error?.message ?? 'UNKNOWN_ERROR',
    };
  }

  const parsed = data as Partial<UpdateNicknameResult>;
  return {
    ok: Boolean(parsed.ok),
    nickname: typeof parsed.nickname === 'string' ? parsed.nickname : undefined,
    nickname_updated_at:
      typeof parsed.nickname_updated_at === 'string' ? parsed.nickname_updated_at : null,
    profile: parsed.profile ? normalizeProfile(parsed.profile) : null,
    error: typeof parsed.error === 'string' ? parsed.error : undefined,
    next_available_at:
      typeof parsed.next_available_at === 'string' ? parsed.next_available_at : null,
    server_now: typeof parsed.server_now === 'string' ? parsed.server_now : null,
  };
}

export async function promoteLinkedNickname(
  customNickname?: string | null,
): Promise<PromoteLinkedNicknameResult> {
  const client = requireClient();

  const { data, error } = await client.rpc('promote_linked_nickname', {
    p_custom_nickname: customNickname ?? null,
  });

  if (error || !data || typeof data !== 'object') {
    return {
      ok: false,
      status: 'error',
      error: error?.message ?? 'UNKNOWN_ERROR',
    };
  }

  const parsed = data as Partial<PromoteLinkedNicknameResult>;
  const status =
    parsed.status === 'promoted' ||
    parsed.status === 'conflict' ||
    parsed.status === 'already_promoted' ||
    parsed.status === 'invalid'
      ? parsed.status
      : 'error';

  return {
    ok: Boolean(parsed.ok),
    status,
    nickname: typeof parsed.nickname === 'string' ? parsed.nickname : undefined,
    attempted_nickname:
      typeof parsed.attempted_nickname === 'string' ? parsed.attempted_nickname : undefined,
    profile: parsed.profile ? normalizeProfile(parsed.profile) : null,
    error: typeof parsed.error === 'string' ? parsed.error : undefined,
  };
}

/**
 * Promotes the current anonymous guest session into a permanent Kakao/Google member
 * via Supabase `linkIdentity`, preserving the exact same `user_id`, LP, and 18 badges.
 */
export async function linkSocialIdentity(
  provider: SocialProvider,
): Promise<{ ok: boolean; identityAlreadyExists?: boolean; error?: string }> {
  const client = requireClient();
  await ensureAnonymousAuth();
  savePendingLinkProvider(provider);

  const { error } = await client.auth.linkIdentity({
    provider,
    options: {
      redirectTo: window.location.origin,
    },
  });

  if (error) {
    clearPendingLinkProvider();
    const errCode = (error as { code?: string }).code;
    if (isIdentityAlreadyExistsError(error.message, errCode)) {
      return { ok: false, identityAlreadyExists: true };
    }
    return {
      ok: false,
      error: error.message || '소셜 계정 연동에 실패했습니다. 잠시 후 다시 시도해 주세요.',
    };
  }

  return { ok: true };
}

/**
 * Signs directly into an existing linked Kakao/Google account via OAuth.
 */
export async function signInWithSocialOAuth(
  provider: SocialProvider,
): Promise<{ ok: boolean; error?: string }> {
  const client = requireClient();
  clearPendingLinkProvider();

  const { error } = await client.auth.signInWithOAuth({
    provider,
    options: {
      redirectTo: window.location.origin,
    },
  });

  if (error) {
    return {
      ok: false,
      error: error.message || '소셜 로그인에 실패했습니다. 잠시 후 다시 시도해 주세요.',
    };
  }

  return { ok: true };
}

export async function signOutSocialAccount(): Promise<void> {
  const client = requireClient();
  clearPendingLinkProvider();
  const { error } = await client.auth.signOut();
  if (error) throw error;
}

export async function updateNickname(nickname: string): Promise<UpdateNicknameResult> {
  const client = requireClient();
  await ensureAnonymousAuth();

  const { data, error } = await client.rpc('update_nickname', {
    p_nickname: nickname,
  });

  if (error || !data || typeof data !== 'object') {
    return {
      ok: false,
      error: error?.message ?? 'UNKNOWN_ERROR',
    };
  }

  const parsed = data as Partial<UpdateNicknameResult>;
  return {
    ok: Boolean(parsed.ok),
    nickname: typeof parsed.nickname === 'string' ? parsed.nickname : undefined,
    nickname_updated_at:
      typeof parsed.nickname_updated_at === 'string' ? parsed.nickname_updated_at : null,
    profile: parsed.profile ? normalizeProfile(parsed.profile) : null,
    error: typeof parsed.error === 'string' ? parsed.error : undefined,
    next_available_at:
      typeof parsed.next_available_at === 'string' ? parsed.next_available_at : null,
    server_now: typeof parsed.server_now === 'string' ? parsed.server_now : null,
  };
}

export async function fetchMyProfile(userId: string): Promise<PlayerProfile | null> {
  const client = requireClient();
  const { data, error } = await client
    .from('player_profiles')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    return null;
  }

  return data ? normalizeProfile(data as PlayerProfile) : null;
}

export async function fetchServerClockOffsetMs(): Promise<number> {
  const client = requireClient();
  const t0 = Date.now();
  const { data, error } = await client.rpc('get_server_time');
  const t1 = Date.now();

  if (error || typeof data !== 'string') {
    return 0;
  }

  const serverMs = new Date(data).getTime();
  if (!Number.isFinite(serverMs)) return 0;

  const estimatedClientAtServer = t0 + (t1 - t0) / 2;
  return Math.round(serverMs - estimatedClientAtServer);
}

export async function createRoom(
  nickname: string,
  gameMode: GameMode = 'offline',
  turnTimerSeconds?: number,
): Promise<{ room: Room; player: Player; profile: PlayerProfile | null }> {
  const client = requireClient();
  const userId = await ensureAnonymousAuth();
  const cleanNick = nickname.trim();

  if (!cleanNick || cleanNick.length > 20) {
    throw new Error('닉네임은 1~20자로 입력해 주세요.');
  }

  let profile: PlayerProfile | null = null;
  try {
    profile = await ensurePlayerProfile(cleanNick);
  } catch {
    // Do not block room creation if Step 3-1 migration has not been executed yet
  }

  // Friendly online rooms: validated 25 / 45 (default) / 60s; strictly NULL for offline mode
  const effectiveTimer =
    gameMode === 'online' ? sanitizeFriendlyTurnTimer(turnTimerSeconds) : null;

  // Try up to 5 times in the extremely unlikely event of a 6-char code collision
  let createdRoom: Room | null = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateRoomCode();
    const { data, error } = await client
      .from('rooms')
      .insert({
        code,
        host_user_id: userId,
        game_mode: gameMode,
        is_ranked: false,
        turn_timer_seconds: effectiveTimer,
        status: 'waiting',
        hand_number: 0,
        street: 'preflop',
        pot: 0,
        current_bet: 0,
        min_raise: 10,
        dealer_seat: 0,
        last_action_text: `${cleanNick}님이 방을 만들었습니다.`,
      })
      .select('*')
      .single();

    if (!error && data) {
      createdRoom = normalizeRoom(data as Room);
      break;
    }

    // 23505 = unique violation on room code
    if (error && error.code !== '23505') {
      throw error;
    }
  }

  if (!createdRoom) {
    throw new Error('방 생성에 실패했습니다. 다시 시도해 주세요.');
  }

  const expectedMode: JoinRoomExpectedMode = gameMode === 'online' ? 'friendly' : 'offline';
  const { data: playerData, error: joinError } = await client.rpc('join_room_by_code', {
    p_code: createdRoom.code,
    p_nickname: cleanNick,
    p_expected_mode: expectedMode,
  });

  if (joinError || !playerData) {
    throw new Error(mapRpcError(joinError?.message));
  }

  return { room: createdRoom, player: normalizePlayer(playerData as Player), profile };
}

export async function joinRoomByCode(
  code: string,
  nickname: string,
  expectedMode: JoinRoomExpectedMode,
): Promise<{ room: Room; player: Player; profile: PlayerProfile | null }> {
  const client = requireClient();
  await ensureAnonymousAuth();

  const cleanCode = code.trim().replace(/\s+/g, '').toUpperCase();
  const cleanNick = nickname.trim();

  if (cleanCode.length !== 6) {
    throw new Error('방 코드는 6자리 영문/숫자입니다.');
  }
  if (!cleanNick || cleanNick.length > 20) {
    throw new Error('닉네임은 1~20자로 입력해 주세요.');
  }

  // Frontend defense-in-depth mode verification BEFORE invoking join RPC
  const { data: preRoomData } = await client
    .from('rooms')
    .select('id, game_mode, is_ranked, status')
    .eq('code', cleanCode)
    .maybeSingle();

  if (preRoomData) {
    const preCheck = validateRoomModeForJoin(
      {
        game_mode: preRoomData.game_mode === 'online' ? 'online' : 'offline',
        is_ranked: Boolean(preRoomData.is_ranked),
      },
      expectedMode,
    );
    if (!preCheck.ok) {
      throw new Error(preCheck.error);
    }
  }

  let profile: PlayerProfile | null = null;
  try {
    profile = await ensurePlayerProfile(cleanNick);
  } catch {
    // Do not block joining if Step 3-1 migration has not been executed yet
  }

  const { data: playerData, error: joinError } = await client.rpc('join_room_by_code', {
    p_code: cleanCode,
    p_nickname: cleanNick,
    p_expected_mode: expectedMode,
  });

  if (joinError || !playerData) {
    throw new Error(mapRpcError(joinError?.message));
  }

  const player = normalizePlayer(playerData as Player);
  const { data: roomData, error: roomError } = await client
    .from('rooms')
    .select('*')
    .eq('id', player.room_id)
    .single();

  if (roomError || !roomData) {
    throw new Error('방 정보를 불러오지 못했습니다.');
  }

  const normalizedRoom = normalizeRoom(roomData as Room);
  const postCheck = validateRoomModeForJoin(normalizedRoom, expectedMode);
  if (!postCheck.ok) {
    throw new Error(postCheck.error);
  }

  return { room: normalizedRoom, player, profile };
}

export interface FriendlyRoomInvitePreview {
  code: string;
  status: Room['status'];
  turn_timer_seconds: FriendlyTurnTimerSeconds;
  player_count: number;
  max_players: number;
}

/**
 * Fetches lightweight public preview info (turn timer & occupancy) for a 6-char Friendly room code.
 * Ranked & offline codes strictly return `null` (zero information leakage).
 */
export async function fetchFriendlyRoomInvitePreview(
  code: string,
): Promise<FriendlyRoomInvitePreview | null> {
  const cleanCode = code.trim().replace(/\s+/g, '').toUpperCase();
  if (cleanCode.length !== 6) return null;

  const client = requireClient();

  const { data, error } = await client.rpc('get_friendly_room_invite_info', {
    p_code: cleanCode,
  });

  if (!error && data && typeof data === 'object') {
    const parsed = data as {
      found?: boolean;
      code?: string;
      status?: string;
      turn_timer_seconds?: number | null;
      player_count?: number;
      max_players?: number;
    };
    if (!parsed.found) return null;
    const resolved = resolveRoomTurnTimerSeconds({
      game_mode: 'online',
      is_ranked: false,
      turn_timer_seconds:
        typeof parsed.turn_timer_seconds === 'number' ? parsed.turn_timer_seconds : null,
    });
    return {
      code: typeof parsed.code === 'string' ? parsed.code : cleanCode,
      status:
        parsed.status === 'playing' || parsed.status === 'finished' ? parsed.status : 'waiting',
      turn_timer_seconds: sanitizeFriendlyTurnTimer(resolved),
      player_count: typeof parsed.player_count === 'number' ? parsed.player_count : 0,
      max_players: typeof parsed.max_players === 'number' ? parsed.max_players : 6,
    };
  }

  // Graceful fallback when Step 4-9 RPC is not yet deployed (authenticated sessions only)
  const { data: sessionData } = await client.auth.getSession();
  if (!sessionData.session?.user?.id) {
    return null;
  }

  const { data: roomRow } = await client
    .from('rooms')
    .select('id, code, game_mode, is_ranked, status, turn_timer_seconds')
    .eq('code', cleanCode)
    .maybeSingle();

  if (!roomRow || roomRow.game_mode !== 'online' || roomRow.is_ranked) {
    return null;
  }

  const resolved = resolveRoomTurnTimerSeconds({
    game_mode: 'online',
    is_ranked: false,
    turn_timer_seconds:
      typeof roomRow.turn_timer_seconds === 'number' ? roomRow.turn_timer_seconds : null,
  });

  const { count } = await client
    .from('players')
    .select('id', { count: 'exact', head: true })
    .eq('room_id', roomRow.id);

  return {
    code: roomRow.code,
    status:
      roomRow.status === 'playing' || roomRow.status === 'finished' ? roomRow.status : 'waiting',
    turn_timer_seconds: sanitizeFriendlyTurnTimer(resolved),
    player_count: typeof count === 'number' ? count : 0,
    max_players: 6,
  };
}

/**
 * Host-only RPC to update the turn timer (25 / 45 / 60s) of a waiting Friendly online room.
 */
export async function updateFriendlyRoomTurnTimer(
  roomId: string,
  turnTimerSeconds: number,
): Promise<{ ok: boolean; turn_timer_seconds: FriendlyTurnTimerSeconds }> {
  const client = requireClient();
  await ensureAnonymousAuth();

  const safeTimer = sanitizeFriendlyTurnTimer(turnTimerSeconds);
  const { data, error } = await client.rpc('update_friendly_room_turn_timer', {
    p_room_id: roomId,
    p_turn_timer_seconds: safeTimer,
  });

  if (error || !data) {
    throw new Error(mapRpcError(error?.message));
  }

  const parsed = data as { ok?: boolean; turn_timer_seconds?: number };
  return {
    ok: Boolean(parsed.ok),
    turn_timer_seconds: sanitizeFriendlyTurnTimer(parsed.turn_timer_seconds),
  };
}

export async function fetchRoomSnapshotByCode(code: string): Promise<GameStateSnapshot | null> {
  const client = requireClient();
  const cleanCode = code.trim().replace(/\s+/g, '').toUpperCase();

  const { data: roomData, error: roomError } = await client
    .from('rooms')
    .select('*')
    .eq('code', cleanCode)
    .maybeSingle();

  if (roomError) throw roomError;
  if (!roomData) return null;

  const { data: playersData, error: playersError } = await client
    .from('players')
    .select('*')
    .eq('room_id', roomData.id)
    .order('seat_index', { ascending: true });

  if (playersError) throw playersError;

  return {
    room: normalizeRoom(roomData as Room),
    players: ((playersData ?? []) as Player[]).map(normalizePlayer),
  };
}

export async function fetchRoomSnapshotById(roomId: string): Promise<GameStateSnapshot | null> {
  const client = requireClient();

  const { data: roomData, error: roomError } = await client
    .from('rooms')
    .select('*')
    .eq('id', roomId)
    .maybeSingle();

  if (roomError) throw roomError;
  if (!roomData) return null;

  const { data: playersData, error: playersError } = await client
    .from('players')
    .select('*')
    .eq('room_id', roomId)
    .order('seat_index', { ascending: true });

  if (playersError) throw playersError;

  return {
    room: normalizeRoom(roomData as Room),
    players: ((playersData ?? []) as Player[]).map(normalizePlayer),
  };
}

export interface CommitActionGuard {
  expectedHandNumber: number;
  expectedStreet: Street;
  requireMyTurn: boolean;
}

export async function commitGameState(
  expectedVersion: number,
  nextState: GameStateSnapshot,
  actionGuard?: CommitActionGuard,
): Promise<number> {
  const client = requireClient();

  const roomPatch: Record<string, unknown> = {
    status: nextState.room.status,
    hand_number: nextState.room.hand_number,
    blind_level: nextState.room.blind_level,
    hands_in_blind_level: nextState.room.hands_in_blind_level,
    blind_up_reason: nextState.room.blind_up_reason,
    previous_blind_level: nextState.room.previous_blind_level,
    blind_up_hand_number: nextState.room.blind_up_hand_number,
    is_final_turbo: nextState.room.is_final_turbo,
    final_turbo_triggered_at: nextState.room.final_turbo_triggered_at,
    street: nextState.room.street,
    pot: nextState.room.pot,
    current_bet: nextState.room.current_bet,
    min_raise: nextState.room.min_raise,
    dealer_seat: nextState.room.dealer_seat,
    current_turn_seat: nextState.room.current_turn_seat,
    last_aggressor_seat: nextState.room.last_aggressor_seat,
    last_action_text: nextState.room.last_action_text,
  };

  if (actionGuard) {
    roomPatch._expected_hand_number = actionGuard.expectedHandNumber;
    roomPatch._expected_street = actionGuard.expectedStreet;
    roomPatch._require_my_turn = actionGuard.requireMyTurn;
  }

  const playersPatch = nextState.players.map((p) => ({
    id: p.id,
    chips: p.chips,
    hand_start_chips: p.hand_start_chips,
    current_bet: p.current_bet,
    total_hand_bet: p.total_hand_bet,
    is_folded: p.is_folded,
    is_all_in: p.is_all_in,
    has_acted: p.has_acted,
    is_eliminated: p.is_eliminated,
    finish_rank: p.finish_rank,
  }));

  const { data, error } = await client.rpc('commit_game_state', {
    p_room_id: nextState.room.id,
    p_expected_version: expectedVersion,
    p_room_patch: roomPatch,
    p_players_patch: playersPatch,
  });

  if (error) {
    throw new Error(mapRpcError(error.message));
  }

  return data as number;
}

export async function dealOnlineHand(roomId: string): Promise<boolean> {
  const client = requireClient();
  const { data, error } = await client.rpc('deal_online_hand', {
    p_room_id: roomId,
  });

  if (error) {
    throw new Error(mapRpcError(error.message));
  }

  return Boolean(data);
}

export async function dealCommunityCards(
  roomId: string,
  targetStreet: CommunityStreet,
): Promise<string[]> {
  const client = requireClient();
  const { data, error } = await client.rpc('deal_community_cards', {
    p_room_id: roomId,
    p_target_street: targetStreet,
  });

  if (error) {
    throw new Error(mapRpcError(error.message));
  }

  return Array.isArray(data) ? (data as string[]) : [];
}

/**
 * Fetches hole cards visible to the current authenticated user via RLS
 * (strictly own 2 cards during play; additionally revealed cards at showdown).
 * Never persisted to localStorage or sessionStorage.
 */
export async function fetchVisibleHoleCards(
  roomId: string,
  handNumber: number,
): Promise<PlayerHoleCards[]> {
  if (!roomId || !Number.isInteger(handNumber) || handNumber < 1) {
    return [];
  }

  const client = requireClient();
  const { data, error } = await client
    .from('player_hole_cards')
    .select('room_id, hand_number, player_id, user_id, cards, is_revealed')
    .eq('room_id', roomId)
    .eq('hand_number', handNumber);

  if (error) {
    throw error;
  }

  return ((data ?? []) as PlayerHoleCards[]).filter(
    (row) => row.room_id === roomId && row.hand_number === handNumber,
  );
}

// ----------------------------------------------------------------------------
// Step 3-4: Private Friendly Room AI Bot Invite / Remove / Server Turn RPCs
// ----------------------------------------------------------------------------

export async function addBotToRoom(roomId: string): Promise<Player> {
  const client = requireClient();
  const { data, error } = await client.rpc('add_bot_to_room', {
    p_room_id: roomId,
  });

  if (error || !data) {
    throw new Error(mapRpcError(error?.message));
  }

  return normalizePlayer(data as Player);
}

export async function removeBotFromRoom(roomId: string, playerId: string): Promise<boolean> {
  const client = requireClient();
  const { data, error } = await client.rpc('remove_bot_from_room', {
    p_room_id: roomId,
    p_player_id: playerId,
  });

  if (error) {
    throw new Error(mapRpcError(error.message));
  }

  return Boolean((data as { removed?: boolean } | null)?.removed);
}

export async function executeBotTurn(
  roomId: string,
  expectedTurnPlayerId: string,
  expectedHandNumber: number,
  expectedStreet: Street,
  expectedVersion?: number,
): Promise<{ status: string; action?: string; reason?: string; preflop_allin_log?: string }> {
  const client = requireClient();
  const { data, error } = await client.rpc('execute_bot_turn', {
    p_room_id: roomId,
    p_expected_turn_player_id: expectedTurnPlayerId,
    p_expected_hand_number: expectedHandNumber,
    p_expected_street: expectedStreet,
    p_expected_version: expectedVersion ?? null,
  });

  if (error) {
    throw new Error(mapRpcError(error.message));
  }

  const parsed =
    (data as {
      status?: string;
      action?: string;
      reason?: string;
      preflop_allin_log?: string;
    } | null) ?? {};
  return {
    status: parsed.status ?? 'SKIPPED',
    action: parsed.action,
    reason: parsed.reason,
    preflop_allin_log: parsed.preflop_allin_log,
  };
}

export async function revealShowdownCards(roomId: string): Promise<boolean> {
  const client = requireClient();
  const { data, error } = await client.rpc('reveal_showdown_cards', {
    p_room_id: roomId,
  });

  if (error) {
    throw new Error(mapRpcError(error.message));
  }

  return Boolean(data);
}

export interface SettleHandEdgeResult {
  settlement: HandSettlementPayload;
  myIceHeartStatus: MyIceHeartStatus | null;
}

function normalizeIceHeartStatus(raw: unknown): MyIceHeartStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as {
    consecutive_preflop_folds?: unknown;
    ice_heart_snipe_count?: unknown;
    is_armed?: unknown;
  };
  const toNonNegInt = (v: unknown): number => {
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const consecutivePreflopFolds = toNonNegInt(rec.consecutive_preflop_folds);
  const snipeCount = toNonNegInt(rec.ice_heart_snipe_count);
  const isArmed =
    typeof rec.is_armed === 'boolean'
      ? rec.is_armed
      : consecutivePreflopFolds >= 3 && snipeCount === 0;

  return {
    consecutive_preflop_folds: consecutivePreflopFolds,
    ice_heart_snipe_count: snipeCount,
    is_armed: isArmed,
  };
}

/**
 * Invokes the Zero-Trust `settle-hand` Supabase Edge Function and returns both
 * the settlement payload and (for official ranked matches) the caller's updated
 * personal Ice Heart status snapshot.
 */
export async function invokeSettleHandEdgeFunctionDetailed(
  roomId: string,
): Promise<SettleHandEdgeResult> {
  const client = requireClient();
  const { data, error } = await client.functions.invoke('settle-hand', {
    body: { roomId },
  });

  if (error) {
    let serverErrorCode = error.message;
    try {
      const ctx = (error as { context?: Response }).context;
      if (ctx && typeof ctx.json === 'function') {
        const parsed = (await ctx.json()) as { error?: string };
        if (parsed?.error) {
          serverErrorCode = parsed.error;
        }
      }
    } catch {
      // keep fallback error message
    }
    throw new Error(mapRpcError(serverErrorCode));
  }

  const parsedData = data as {
    settlement?: HandSettlementPayload;
    my_ice_heart_status?: unknown;
  } | null;

  const settlement = parsedData?.settlement;
  if (!settlement) {
    throw new Error('서버 정산 응답을 받지 못했습니다.');
  }

  return {
    settlement,
    myIceHeartStatus: normalizeIceHeartStatus(parsedData?.my_ice_heart_status),
  };
}

/**
 * Invokes the Zero-Trust `settle-hand` Supabase Edge Function.
 * Client sends ONLY `{ roomId }`; the server evaluates hands, computes side pots,
 * reveals non-folded cards on showdown, and commits chips via `service_role`.
 */
export async function invokeSettleHandEdgeFunction(
  roomId: string,
): Promise<HandSettlementPayload> {
  const { settlement } = await invokeSettleHandEdgeFunctionDetailed(roomId);
  return settlement;
}

export async function fetchHandSettlement(
  roomId: string,
  handNumber: number,
): Promise<HandSettlementRecord | null> {
  const client = requireClient();
  const { data, error } = await client
    .from('hand_settlements')
    .select('room_id, hand_number, settlement_type, result_json, created_at')
    .eq('room_id', roomId)
    .eq('hand_number', handNumber)
    .maybeSingle();

  if (error) {
    throw error;
  }

  return (data as HandSettlementRecord | null) ?? null;
}

export async function triggerTurnTimeout(
  roomId: string,
): Promise<{ acted: boolean; reason?: string }> {
  const client = requireClient();
  const { data, error } = await client.rpc('handle_turn_timeout', {
    p_room_id: roomId,
  });

  if (error) {
    throw new Error(mapRpcError(error.message));
  }

  const parsed = (data as { acted?: boolean; reason?: string } | null) ?? {};
  return {
    acted: Boolean(parsed.acted),
    reason: parsed.reason,
  };
}

export async function setPlayerSitOut(roomId: string, sitOut: boolean): Promise<Player> {
  const client = requireClient();
  const { data, error } = await client.rpc('toggle_sit_out', {
    p_room_id: roomId,
    p_sit_out: sitOut,
  });

  if (error || !data) {
    throw new Error(mapRpcError(error?.message));
  }

  return normalizePlayer(data as Player);
}

export async function autoStartNextHand(
  roomId: string,
  expectedHandNumber: number,
): Promise<{ started: boolean; reason?: string }> {
  const client = requireClient();
  const { data, error } = await client.rpc('auto_start_next_hand', {
    p_room_id: roomId,
    p_expected_hand_number: expectedHandNumber,
  });

  if (error) {
    throw new Error(mapRpcError(error.message));
  }

  const parsed = (data as { started?: boolean; reason?: string } | null) ?? {};
  return {
    started: Boolean(parsed.started),
    reason: parsed.reason,
  };
}

export async function leaveOnlineRoom(
  roomId: string,
): Promise<{ left: boolean; mode?: string }> {
  const client = requireClient();
  const { data, error } = await client.rpc('leave_online_room', {
    p_room_id: roomId,
  });

  if (error) {
    throw new Error(mapRpcError(error.message));
  }

  const parsed = (data as { left?: boolean; mode?: string } | null) ?? {};
  return {
    left: Boolean(parsed.left),
    mode: parsed.mode,
  };
}

export async function leaveFinishedFriendlyRoom(
  roomId: string,
): Promise<{ left: boolean; mode?: string }> {
  const client = requireClient();
  const { data, error } = await client.rpc('leave_finished_friendly_room', {
    p_room_id: roomId,
  });

  if (error) {
    throw new Error(mapRpcError(error.message));
  }

  const parsed = (data as { left?: boolean; mode?: string } | null) ?? {};
  return {
    left: Boolean(parsed.left),
    mode: parsed.mode,
  };
}

export async function returnFriendlyRoomToWaiting(
  roomId: string,
): Promise<{ ok: boolean; already_waiting?: boolean; host_user_id?: string | null }> {
  const client = requireClient();
  await ensureAnonymousAuth();

  const { data, error } = await client.rpc('return_friendly_room_to_waiting', {
    p_room_id: roomId,
  });

  if (error || !data) {
    throw new Error(mapRpcError(error?.message));
  }

  const parsed = data as {
    ok?: boolean;
    already_waiting?: boolean;
    host_user_id?: string | null;
  };
  return {
    ok: Boolean(parsed.ok),
    already_waiting: Boolean(parsed.already_waiting),
    host_user_id: typeof parsed.host_user_id === 'string' ? parsed.host_user_id : null,
  };
}

export async function leaveWaitingRoom(roomId: string, playerId: string): Promise<void> {
  const client = requireClient();
  const { error } = await client
    .from('players')
    .delete()
    .eq('id', playerId)
    .eq('room_id', roomId);
  if (error) throw error;
}

// ----------------------------------------------------------------------------
// Step 3-2: 6-Player Fixed Ranked Matchmaking Queue & Rejoin RPCs
// ----------------------------------------------------------------------------

export async function fetchActiveRankedRoom(): Promise<ActiveRankedRoomInfo> {
  const client = requireClient();
  const { data: sessionData } = await client.auth.getSession();
  if (!sessionData.session?.user?.id) {
    return {
      has_active_room: false,
      room_id: null,
      room_code: null,
      alive_count: 0,
      current_expected_rank: null,
    };
  }

  const { data, error } = await client.rpc('get_my_active_ranked_room');
  if (error || !data) {
    // Graceful fallback if an environment has only the older RPC alias
    const legacy = await client.rpc('get_active_ranked_room');
    if (legacy.error || !legacy.data) {
      return {
        has_active_room: false,
        room_id: null,
        room_code: null,
        alive_count: 0,
        current_expected_rank: null,
      };
    }
    const parsedLegacy = legacy.data as Partial<ActiveRankedRoomInfo>;
    return {
      has_active_room: Boolean(parsedLegacy.has_active_room && parsedLegacy.room_id),
      room_id: typeof parsedLegacy.room_id === 'string' ? parsedLegacy.room_id : null,
      room_code: typeof parsedLegacy.room_code === 'string' ? parsedLegacy.room_code : null,
      room_status: parsedLegacy.room_status ?? null,
      alive_count: typeof parsedLegacy.alive_count === 'number' ? parsedLegacy.alive_count : undefined,
      current_expected_rank:
        typeof parsedLegacy.current_expected_rank === 'number'
          ? parsedLegacy.current_expected_rank
          : null,
      is_sitting_out: Boolean(parsedLegacy.is_sitting_out),
      has_left: Boolean(parsedLegacy.has_left),
      nickname: typeof parsedLegacy.nickname === 'string' ? parsedLegacy.nickname : null,
    };
  }

  const parsed = data as Partial<ActiveRankedRoomInfo>;
  const aliveCount =
    typeof parsed.alive_count === 'number' && parsed.alive_count > 0
      ? Math.floor(parsed.alive_count)
      : 0;
  const expectedRank =
    typeof parsed.current_expected_rank === 'number' && parsed.current_expected_rank > 0
      ? Math.floor(parsed.current_expected_rank)
      : aliveCount > 0
        ? aliveCount
        : null;

  return {
    has_active_room: Boolean(parsed.has_active_room && parsed.room_id),
    room_id: typeof parsed.room_id === 'string' ? parsed.room_id : null,
    room_code: typeof parsed.room_code === 'string' ? parsed.room_code : null,
    room_status: parsed.room_status ?? null,
    alive_count: aliveCount,
    current_expected_rank: expectedRank,
    is_sitting_out: Boolean(parsed.is_sitting_out),
    has_left: Boolean(parsed.has_left),
    nickname: typeof parsed.nickname === 'string' ? parsed.nickname : null,
    ranked_cooldown_until:
      typeof parsed.ranked_cooldown_until === 'string' ? parsed.ranked_cooldown_until : null,
    server_now: typeof parsed.server_now === 'string' ? parsed.server_now : null,
  };
}

export async function forfeitRankedMatch(roomId: string): Promise<ForfeitRankedMatchResult> {
  const client = requireClient();
  await ensureAnonymousAuth();

  const { data, error } = await client.rpc('forfeit_ranked_match', {
    p_room_id: roomId,
  });

  if (error || !data) {
    throw new Error(mapRpcError(error?.message));
  }

  const raw = data as Partial<ForfeitRankedMatchResult> & { finish_rank?: number | null };
  const toNullableInt = (v: unknown): number | null => {
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    return Number.isFinite(n) ? Math.floor(n) : null;
  };

  const finalRank = toNullableInt(raw.final_rank ?? raw.finish_rank);
  const lpDelta = toNullableInt(raw.applied_lp_delta ?? raw.lp_delta);
  const lpAfter = toNullableInt(raw.new_lp ?? raw.lp_after);
  const earlyCount1h = toNullableInt(raw.early_forfeit_count_1h) ?? 0;
  const cooldownMinutes = toNullableInt(raw.cooldown_minutes) ?? 0;

  return {
    forfeited: Boolean(raw.forfeited),
    already_settled: Boolean(raw.already_settled),
    room_id: typeof raw.room_id === 'string' ? raw.room_id : roomId,
    room_finished: Boolean(raw.room_finished),
    final_rank: finalRank,
    lp_before: toNullableInt(raw.lp_before),
    lp_base_delta: toNullableInt(raw.lp_base_delta),
    lp_elo_delta: toNullableInt(raw.lp_elo_delta),
    lp_shield_applied: Boolean(raw.lp_shield_applied),
    lp_delta: lpDelta,
    lp_after: lpAfter,
    applied_lp_delta: lpDelta,
    new_lp: lpAfter,
    hit_lp_floor: Boolean(raw.hit_lp_floor),
    is_early_forfeit: Boolean(raw.is_early_forfeit),
    early_forfeit_warning: Boolean(raw.early_forfeit_warning),
    early_forfeit_count_1h: Math.max(0, earlyCount1h),
    cooldown_until: typeof raw.cooldown_until === 'string' ? raw.cooldown_until : null,
    cooldown_minutes: Math.max(0, cooldownMinutes),
  };
}

export async function rejoinRankedRoom(roomId: string): Promise<{
  rejoined: boolean;
  reason?: string;
  room_id: string;
  room_code: string;
  nickname?: string;
}> {
  const client = requireClient();
  await ensureAnonymousAuth();

  const { data, error } = await client.rpc('rejoin_ranked_room', {
    p_room_id: roomId,
  });

  if (error || !data) {
    throw new Error(mapRpcError(error?.message));
  }

  const parsed = data as {
    rejoined?: boolean;
    reason?: string;
    room_id?: string;
    room_code?: string;
    nickname?: string;
  };
  return {
    rejoined: Boolean(parsed.rejoined),
    reason: parsed.reason,
    room_id: parsed.room_id ?? roomId,
    room_code: parsed.room_code ?? '',
    nickname: parsed.nickname,
  };
}

export async function joinRankedQueue(nickname: string): Promise<RankedQueueResponse> {
  const client = requireClient();
  await ensureAnonymousAuth();
  const cleanNick = nickname.trim().slice(0, 20);
  if (!cleanNick) {
    throw new Error('닉네임은 1~20자로 입력해 주세요.');
  }

  const { data, error } = await client.rpc('join_ranked_queue', {
    p_nickname: cleanNick,
  });

  if (error || !data) {
    throw new Error(mapRpcError(error?.message));
  }

  const parsed = data as Partial<RankedQueueResponse>;
  return {
    status: parsed.status ?? 'not_in_queue',
    error: typeof parsed.error === 'string' ? parsed.error : null,
    active_count: typeof parsed.active_count === 'number' ? parsed.active_count : 0,
    matched_room_id: typeof parsed.matched_room_id === 'string' ? parsed.matched_room_id : null,
    matched_room_code:
      typeof parsed.matched_room_code === 'string' ? parsed.matched_room_code : null,
    wait_seconds: typeof parsed.wait_seconds === 'number' ? parsed.wait_seconds : 0,
    room_id: typeof parsed.room_id === 'string' ? parsed.room_id : null,
    room_code: typeof parsed.room_code === 'string' ? parsed.room_code : null,
    alive_count: typeof parsed.alive_count === 'number' ? parsed.alive_count : undefined,
    current_expected_rank:
      typeof parsed.current_expected_rank === 'number' ? parsed.current_expected_rank : null,
    cooldown_until: typeof parsed.cooldown_until === 'string' ? parsed.cooldown_until : null,
  };
}

export async function heartbeatRankedQueue(): Promise<RankedQueueResponse> {
  const client = requireClient();
  const { data, error } = await client.rpc('heartbeat_ranked_queue');

  if (error || !data) {
    throw new Error(mapRpcError(error?.message));
  }

  const parsed = data as Partial<RankedQueueResponse>;
  return {
    status: parsed.status ?? 'not_in_queue',
    error: typeof parsed.error === 'string' ? parsed.error : null,
    active_count: typeof parsed.active_count === 'number' ? parsed.active_count : 0,
    matched_room_id: typeof parsed.matched_room_id === 'string' ? parsed.matched_room_id : null,
    matched_room_code:
      typeof parsed.matched_room_code === 'string' ? parsed.matched_room_code : null,
    wait_seconds: typeof parsed.wait_seconds === 'number' ? parsed.wait_seconds : 0,
    room_id: typeof parsed.room_id === 'string' ? parsed.room_id : null,
    room_code: typeof parsed.room_code === 'string' ? parsed.room_code : null,
    cooldown_until: typeof parsed.cooldown_until === 'string' ? parsed.cooldown_until : null,
  };
}

export async function fetchMyRankedQueueStatus(): Promise<RankedQueueResponse> {
  const empty: RankedQueueResponse = {
    status: 'not_in_queue',
    active_count: 0,
    matched_room_id: null,
    matched_room_code: null,
    wait_seconds: 0,
  };
  const client = requireClient();
  const { data, error } = await client.rpc('get_my_ranked_queue_status');
  if (error || !data) return empty;

  const parsed = data as Partial<RankedQueueResponse>;
  return {
    status: parsed.status ?? 'not_in_queue',
    active_count: typeof parsed.active_count === 'number' ? parsed.active_count : 0,
    matched_room_id: typeof parsed.matched_room_id === 'string' ? parsed.matched_room_id : null,
    matched_room_code:
      typeof parsed.matched_room_code === 'string' ? parsed.matched_room_code : null,
    wait_seconds: typeof parsed.wait_seconds === 'number' ? parsed.wait_seconds : 0,
  };
}

export async function leaveRankedQueue(): Promise<{
  cancelled: boolean;
  status: string;
  matched_room_id: string | null;
  matched_room_code: string | null;
}> {
  const client = requireClient();
  const { data, error } = await client.rpc('leave_ranked_queue');

  if (error || !data) {
    throw new Error(mapRpcError(error?.message));
  }

  const parsed = data as {
    cancelled?: boolean;
    status?: string;
    matched_room_id?: string | null;
    matched_room_code?: string | null;
  };
  return {
    cancelled: Boolean(parsed.cancelled),
    status: parsed.status ?? 'not_in_queue',
    matched_room_id: typeof parsed.matched_room_id === 'string' ? parsed.matched_room_id : null,
    matched_room_code:
      typeof parsed.matched_room_code === 'string' ? parsed.matched_room_code : null,
  };
}

// ----------------------------------------------------------------------------
// Step 3-5: Official Top 100 Leaderboard, Official Badges & Table Public Meta
// ----------------------------------------------------------------------------

export async function fetchMyBadges(userId: string): Promise<UserBadge[]> {
  const client = requireClient();
  const { data, error } = await client
    .from('user_badges')
    .select('user_id, badge_id, unlocked_at, metadata')
    .eq('user_id', userId);

  if (error || !data) return [];
  return (data as UserBadge[]).map((row) => ({
    ...row,
    metadata: (row.metadata ?? {}) as WeeklyBadgeMetadata,
  }));
}

export async function fetchMyBadgeProgress(userId: string): Promise<UserBadgeProgress[]> {
  const client = requireClient();
  const { data, error } = await client
    .from('user_badge_progress')
    .select('user_id, badge_id, current_value, updated_at')
    .eq('user_id', userId);

  if (error || !data) return [];
  return data as UserBadgeProgress[];
}

export async function equipBadge(
  badgeId: string | null,
): Promise<{ ok: boolean; equipped_badge_id: string | null }> {
  const client = requireClient();
  await ensureAnonymousAuth();

  const { data, error } = await client.rpc('equip_badge', {
    p_badge_id: badgeId,
  });

  if (error || !data) {
    throw new Error(mapRpcError(error?.message));
  }

  const parsed = data as { ok?: boolean; equipped_badge_id?: string | null };
  return {
    ok: Boolean(parsed.ok),
    equipped_badge_id:
      typeof parsed.equipped_badge_id === 'string' ? parsed.equipped_badge_id : null,
  };
}

export async function fetchRankedLeaderboard(limit = 100): Promise<LeaderboardResponse> {
  const client = requireClient();
  await ensureAnonymousAuth();

  const { data, error } = await client.rpc('get_ranked_leaderboard', {
    p_limit: limit,
  });

  if (error || !data) {
    throw new Error(mapRpcError(error?.message));
  }

  const parsed = data as {
    entries?: LeaderboardEntry[];
    my_entry?: LeaderboardEntry | null;
    server_now?: string;
  };

  return {
    entries: Array.isArray(parsed.entries) ? parsed.entries : [],
    my_entry: parsed.my_entry ?? null,
    server_now: typeof parsed.server_now === 'string' ? parsed.server_now : new Date().toISOString(),
  };
}

export async function fetchMyRankedStanding(): Promise<MyRankedStanding | null> {
  const client = requireClient();
  const { data: sessionData } = await client.auth.getSession();
  if (!sessionData.session?.user?.id) {
    return null;
  }

  const { data, error } = await client.rpc('get_my_ranked_standing');
  if (error || !data) {
    return null;
  }

  const raw = data as {
    lp?: unknown;
    ranked_games_played?: unknown;
    ranked_wins?: unknown;
    my_rank?: unknown;
    total_ranked_players?: unknown;
    top_percent?: unknown;
  };

  const toInt = (v: unknown, fallback = 0): number => {
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    return Number.isFinite(n) ? Math.floor(n) : fallback;
  };
  const toNullableNum = (v: unknown): number | null => {
    if (v === null || v === undefined) return null;
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    return Number.isFinite(n) ? n : null;
  };

  const myRank = toNullableNum(raw.my_rank);
  const topPercent = toNullableNum(raw.top_percent);

  return {
    lp: toInt(raw.lp, 1000),
    ranked_games_played: Math.max(0, toInt(raw.ranked_games_played, 0)),
    ranked_wins: Math.max(0, toInt(raw.ranked_wins, 0)),
    my_rank: myRank !== null && myRank >= 1 ? Math.floor(myRank) : null,
    total_ranked_players: Math.max(0, toInt(raw.total_ranked_players, 0)),
    top_percent: topPercent !== null ? topPercent : null,
  };
}

export async function fetchMyIceHeartStatus(roomId: string): Promise<MyIceHeartStatus> {
  const empty: MyIceHeartStatus = {
    consecutive_preflop_folds: 0,
    ice_heart_snipe_count: 0,
    is_armed: false,
  };

  if (!roomId) return empty;
  const client = requireClient();
  const { data: sessionData } = await client.auth.getSession();
  if (!sessionData.session?.user?.id) {
    return empty;
  }

  const { data, error } = await client.rpc('get_my_ice_heart_status', {
    p_room_id: roomId,
  });

  if (error || !data) {
    return empty;
  }

  const raw = data as {
    consecutive_preflop_folds?: unknown;
    ice_heart_snipe_count?: unknown;
    is_armed?: unknown;
  };

  const toNonNegInt = (v: unknown): number => {
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  };

  const consecutivePreflopFolds = toNonNegInt(raw.consecutive_preflop_folds);
  const snipeCount = toNonNegInt(raw.ice_heart_snipe_count);
  const isArmed =
    typeof raw.is_armed === 'boolean'
      ? raw.is_armed
      : consecutivePreflopFolds >= 3 && snipeCount === 0;

  return {
    consecutive_preflop_folds: consecutivePreflopFolds,
    ice_heart_snipe_count: snipeCount,
    is_armed: isArmed,
  };
}

export async function fetchRoomPlayerPublicMeta(
  userIds: string[],
): Promise<Record<string, RoomPlayerPublicMeta>> {
  const uniqueIds = Array.from(new Set(userIds.filter((id) => Boolean(id))));
  if (uniqueIds.length === 0) return {};

  const client = requireClient();
  const [profilesRes, badgesRes] = await Promise.all([
    client
      .from('player_profiles')
      .select('user_id, nickname, lp, games_played, first_place_count, top3_count, equipped_badge_id')
      .in('user_id', uniqueIds),
    client
      .from('user_badges')
      .select('user_id, badge_id, unlocked_at, metadata')
      .in('user_id', uniqueIds),
  ]);

  if (profilesRes.error || !profilesRes.data) {
    return {};
  }

  const badgesByKey = new Map<string, UserBadge>();
  for (const b of (badgesRes.data ?? []) as UserBadge[]) {
    badgesByKey.set(`${b.user_id}:${b.badge_id}`, b);
  }

  const result: Record<string, RoomPlayerPublicMeta> = {};
  for (const raw of profilesRes.data as Array<{
    user_id: string;
    nickname: string;
    lp: number;
    games_played: number;
    first_place_count: number;
    top3_count: number;
    equipped_badge_id: string | null;
  }>) {
    const equippedId = typeof raw.equipped_badge_id === 'string' ? raw.equipped_badge_id : null;
    const matchedBadge = equippedId ? badgesByKey.get(`${raw.user_id}:${equippedId}`) : undefined;

    result[raw.user_id] = {
      user_id: raw.user_id,
      nickname: raw.nickname,
      lp: typeof raw.lp === 'number' ? raw.lp : 1000,
      games_played: typeof raw.games_played === 'number' ? raw.games_played : 0,
      first_place_count: typeof raw.first_place_count === 'number' ? raw.first_place_count : 0,
      top3_count: typeof raw.top3_count === 'number' ? raw.top3_count : 0,
      equipped_badge_id: matchedBadge ? equippedId : null,
      equipped_badge_metadata: matchedBadge ? ((matchedBadge.metadata ?? {}) as WeeklyBadgeMetadata) : null,
      equipped_badge_unlocked_at: matchedBadge?.unlocked_at ?? null,
    };
  }

  return result;
}

function mapRpcError(message?: string): string {
  if (!message) return '요청 처리 중 오류가 발생했습니다.';
  if (
    message.toLowerCase().includes('permission denied') ||
    message.includes('42501') ||
    message.includes('AUTH_REQUIRED')
  ) {
    return '먼저 닉네임을 설정하거나 로그인한 뒤 다시 시도해 주세요.';
  }
  if (message.includes('ROOM_NOT_FOUND')) return '존재하지 않는 방 코드입니다.';
  if (message.includes('INVALID_ROOM_MODE') || message.includes('RANKED_ROOM_JOIN_FORBIDDEN'))
    return INVALID_ROOM_CODE_MODE_ERROR;
  if (message.includes('ROOM_ALREADY_STARTED')) return '이미 게임이 시작된 방입니다.';
  if (message.includes('ROOM_FULL'))
    return '방이 가득 찼습니다. (6-Max 최대 6명 · 오프라인 보드 최대 8명)';
  if (message.includes('DUPLICATE_NICKNAME'))
    return '이미 다른 플레이어가 사용 중인 닉네임입니다. 다른 닉네임을 설정해 주세요.';
  if (message.includes('IN_ACTIVE_GAME'))
    return '게임 진행 중이거나 매칭 대기 중에는 닉네임을 변경할 수 없습니다.';
  if (message.includes('COOLDOWN_ACTIVE'))
    return '닉네임은 7일에 한 번만 변경할 수 있습니다.';
  if (message.includes('HASH_NOT_ALLOWED')) return '닉네임에는 # 문자를 사용할 수 없습니다.';
  if (message.includes('FORBIDDEN_NICKNAME'))
    return '사용할 수 없는 단어가 포함되어 있습니다. 다른 닉네임을 입력해 주세요.';
  if (message.includes('SOCIAL_LINK_REQUIRED'))
    return '카카오 또는 구글 연동 완료 후 고유 닉네임을 소유할 수 있습니다.';
  if (message.includes('INVALID_NICKNAME')) return '닉네임은 2~12자로 입력해 주세요.';
  if (message.includes('VERSION_CONFLICT'))
    return '다른 플레이어의 액션과 겹쳤습니다. 최신 상태로 동기화합니다.';
  if (message.includes('STALE_HAND_STATE') || message.includes('STALE_STREET_STATE'))
    return '라운드 상태가 이미 변경되었습니다. 최신 상태로 동기화합니다.';
  if (message.includes('NOT_YOUR_TURN'))
    return '이미 차례가 지나갔거나 본인 차례가 아닙니다. 최신 상태로 동기화합니다.';
  if (message.includes('NOT_RANKED_ROOM')) return '랭크 게임 방이 아닙니다.';
  if (message.includes('USE_FORFEIT_RANKED_MATCH'))
    return '진행 중인 공식 랭크전은 기권 절차를 통해서만 나갈 수 있습니다.';
  if (message.includes('TIMER_FRIENDLY_ONLY'))
    return '턴 제한 시간은 친선·연습방에서만 변경할 수 있습니다.';
  if (message.includes('TIMER_HOST_ONLY')) return '방장만 턴 제한 시간을 변경할 수 있습니다.';
  if (message.includes('TIMER_WAITING_ONLY'))
    return '게임 시작 전 대기실에서만 턴 제한 시간을 변경할 수 있습니다.';
  if (message.includes('FRIENDLY_ONLY')) return '친선·연습방에서만 대기실로 복귀할 수 있습니다.';
  if (message.includes('ROOM_NOT_FINISHED')) return '종료된 게임에서만 대기실로 복귀할 수 있습니다.';
  if (message.includes('BOTS_NOT_ALLOWED'))
    return 'AI 봇은 비공개 친선·연습방에서만 이용할 수 있습니다.';
  if (message.includes('HOST_ONLY')) return '방장만 AI 봇을 초대하거나 제거할 수 있습니다.';
  if (message.includes('BOT_NOT_FOUND')) return '제거할 AI 봇을 찾을 수 없습니다.';
  if (message.includes('BADGE_NOT_OWNED')) return '아직 획득하지 않은 훈장입니다.';
  if (message.includes('WEEKLY_BADGE_EXPIRED'))
    return '주간 Top 100 훈장 기간이 만료되어 장착할 수 없습니다.';
  if (message.includes('PROFILE_NOT_FOUND')) return '먼저 프로필 닉네임을 설정해 주세요.';
  if (message.includes('NOT_ROOM_MEMBER')) return '이 방의 참가자가 아닙니다.';
  if (message.includes('NOT_ONLINE_MODE') || message.includes('OFFLINE_MODE_NOT_SUPPORTED'))
    return '공식 랭크 또는 친선·연습방에서만 서버 자동 정산을 호출할 수 있습니다.';
  if (message.includes('DECK_NOT_FOUND')) return '덱 정보를 찾을 수 없습니다. 다시 동기화해 주세요.';
  if (message.includes('ZERO_SUM_VIOLATION')) return '칩 총량 정산 검증에 실패했습니다. 다시 동기화해 주세요.';
  if (message.includes('INCOMPLETE_COMMUNITY_CARDS')) return '커뮤니티 카드 5장이 모두 오픈된 뒤 쇼다운 정산이 진행됩니다.';
  if (message.includes('HAND_NOT_READY_FOR_SETTLEMENT') || message.includes('POT_NOT_SETTLEABLE'))
    return '정산 상태를 최신으로 동기화하고 있습니다.';
  if (message.includes('HAND_MISMATCH')) return '핸드 상태가 변경되었습니다. 최신 상태로 동기화합니다.';
  if (message.includes('SERVICE_ROLE_ONLY')) return '허용되지 않은 정산 요청입니다.';
  if (message.includes('AUTH_REQUIRED') || message.includes('UNAUTHORIZED'))
    return '로그인이 필요합니다. 새로고침 후 다시 시도해 주세요.';
  return message;
}
