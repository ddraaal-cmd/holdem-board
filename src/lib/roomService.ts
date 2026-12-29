import type {
  CommunityStreet,
  GameMode,
  GameStateSnapshot,
  HandSettlementPayload,
  HandSettlementRecord,
  Player,
  PlayerHoleCards,
  PlayerProfile,
  Room,
} from '../types/game';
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
    raw.finish_reason === 'all_inactive'
      ? raw.finish_reason
      : null;

  return {
    ...raw,
    game_mode: raw.game_mode === 'online' ? 'online' : 'offline',
    community_cards: Array.isArray(raw.community_cards) ? raw.community_cards : [],
    turn_timer_seconds:
      typeof raw.turn_timer_seconds === 'number' && raw.turn_timer_seconds > 0
        ? raw.turn_timer_seconds
        : null,
    turn_deadline_at: typeof raw.turn_deadline_at === 'string' ? raw.turn_deadline_at : null,
    solo_active_hands:
      typeof raw.solo_active_hands === 'number' && raw.solo_active_hands >= 0
        ? raw.solo_active_hands
        : 0,
    finish_reason: validFinishReason,
  };
}

function normalizePlayer(raw: Player): Player {
  return {
    ...raw,
    consecutive_timeouts:
      typeof raw.consecutive_timeouts === 'number' ? raw.consecutive_timeouts : 0,
    is_sitting_out: Boolean(raw.is_sitting_out),
    has_left: Boolean(raw.has_left),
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

  return data as PlayerProfile;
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

  return (data as PlayerProfile | null) ?? null;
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
  turnTimerSeconds: number | null = null,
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

  // Strictly keep timer disabled in offline mode
  const effectiveTimer =
    gameMode === 'online' && typeof turnTimerSeconds === 'number' && turnTimerSeconds > 0
      ? turnTimerSeconds
      : null;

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

  const { data: playerData, error: joinError } = await client.rpc('join_room_by_code', {
    p_code: createdRoom.code,
    p_nickname: cleanNick,
  });

  if (joinError || !playerData) {
    throw new Error(mapRpcError(joinError?.message));
  }

  return { room: createdRoom, player: normalizePlayer(playerData as Player), profile };
}

export async function joinRoomByCode(
  code: string,
  nickname: string,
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

  let profile: PlayerProfile | null = null;
  try {
    profile = await ensurePlayerProfile(cleanNick);
  } catch {
    // Do not block joining if Step 3-1 migration has not been executed yet
  }

  const { data: playerData, error: joinError } = await client.rpc('join_room_by_code', {
    p_code: cleanCode,
    p_nickname: cleanNick,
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

  return { room: normalizeRoom(roomData as Room), player, profile };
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

export async function commitGameState(
  expectedVersion: number,
  nextState: GameStateSnapshot,
): Promise<number> {
  const client = requireClient();

  const roomPatch = {
    status: nextState.room.status,
    hand_number: nextState.room.hand_number,
    street: nextState.room.street,
    pot: nextState.room.pot,
    current_bet: nextState.room.current_bet,
    min_raise: nextState.room.min_raise,
    dealer_seat: nextState.room.dealer_seat,
    current_turn_seat: nextState.room.current_turn_seat,
    last_aggressor_seat: nextState.room.last_aggressor_seat,
    last_action_text: nextState.room.last_action_text,
  };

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
  const client = requireClient();
  const { data, error } = await client
    .from('player_hole_cards')
    .select('room_id, hand_number, user_id, cards, is_revealed')
    .eq('room_id', roomId)
    .eq('hand_number', handNumber);

  if (error) {
    throw error;
  }

  return (data ?? []) as PlayerHoleCards[];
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

/**
 * Invokes the Zero-Trust `settle-hand` Supabase Edge Function.
 * Client sends ONLY `{ roomId }`; the server evaluates hands, computes side pots,
 * reveals non-folded cards on showdown, and commits chips via `service_role`.
 */
export async function invokeSettleHandEdgeFunction(
  roomId: string,
): Promise<HandSettlementPayload> {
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

  const settlement = (data as { settlement?: HandSettlementPayload } | null)?.settlement;
  if (!settlement) {
    throw new Error('서버 정산 응답을 받지 못했습니다.');
  }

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

export async function leaveWaitingRoom(roomId: string, playerId: string): Promise<void> {
  const client = requireClient();
  const { error } = await client
    .from('players')
    .delete()
    .eq('id', playerId)
    .eq('room_id', roomId);
  if (error) throw error;
}

function mapRpcError(message?: string): string {
  if (!message) return '요청 처리 중 오류가 발생했습니다.';
  if (message.includes('ROOM_NOT_FOUND')) return '존재하지 않는 방 코드입니다.';
  if (message.includes('ROOM_ALREADY_STARTED')) return '이미 게임이 시작된 방입니다.';
  if (message.includes('ROOM_FULL')) return '방이 가득 찼습니다. (최대 8명)';
  if (message.includes('INVALID_NICKNAME')) return '닉네임은 1~20자로 입력해 주세요.';
  if (message.includes('VERSION_CONFLICT'))
    return '다른 플레이어의 액션과 겹쳤습니다. 최신 상태로 동기화합니다.';
  if (message.includes('NOT_ROOM_MEMBER')) return '이 방의 참가자가 아닙니다.';
  if (message.includes('NOT_ONLINE_MODE') || message.includes('OFFLINE_MODE_NOT_SUPPORTED'))
    return '온라인 카드 모드에서만 서버 자동 정산을 호출할 수 있습니다.';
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
