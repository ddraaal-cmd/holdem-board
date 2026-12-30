import type { GameMode, RoomStatus } from '../types/game';

export type JoinRoomExpectedMode = 'friendly' | 'offline';

export const INVALID_ROOM_CODE_MODE_ERROR = '입장할 수 없는 방 코드입니다.';

export interface RoomModeCheckTarget {
  game_mode: GameMode;
  is_ranked: boolean;
}

/**
 * Classifies a room into its canonical join mode: 'ranked' | 'friendly' | 'offline'.
 */
export function getCanonicalRoomMode(
  room: RoomModeCheckTarget,
): 'ranked' | 'friendly' | 'offline' {
  if (room.is_ranked) return 'ranked';
  return room.game_mode === 'online' ? 'friendly' : 'offline';
}

/**
 * Strictly verifies that a room matches the expected entry point mode and is NOT a ranked room.
 * Ranked rooms can NEVER be joined via room code (matchmaking / official rejoin only).
 */
export function validateRoomModeForJoin(
  room: RoomModeCheckTarget,
  expectedMode: JoinRoomExpectedMode,
): { ok: true } | { ok: false; error: string } {
  const actualMode = getCanonicalRoomMode(room);
  if (actualMode === 'ranked' || actualMode !== expectedMode) {
    return { ok: false, error: INVALID_ROOM_CODE_MODE_ERROR };
  }
  return { ok: true };
}

/**
 * Room code & copy buttons are strictly hidden once a game is playing or finished (all modes),
 * and are NEVER displayed for official ranked rooms even in waiting status.
 */
export function canDisplayRoomCode(room: {
  status: RoomStatus;
  is_ranked: boolean;
}): boolean {
  return room.status === 'waiting' && !room.is_ranked;
}
