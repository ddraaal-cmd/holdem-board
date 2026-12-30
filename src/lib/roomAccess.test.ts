import { describe, expect, it } from 'vitest';
import {
  canDisplayRoomCode,
  INVALID_ROOM_CODE_MODE_ERROR,
  validateRoomModeForJoin,
} from './roomAccess';

describe('Room Code Exposure & Cross-Mode Join Security', () => {
  it('hides room code and copy UI for all modes while playing or finished, and for ranked rooms always', () => {
    expect(canDisplayRoomCode({ status: 'waiting', is_ranked: false })).toBe(true);
    expect(canDisplayRoomCode({ status: 'waiting', is_ranked: true })).toBe(false);
    expect(canDisplayRoomCode({ status: 'playing', is_ranked: false })).toBe(false);
    expect(canDisplayRoomCode({ status: 'playing', is_ranked: true })).toBe(false);
    expect(canDisplayRoomCode({ status: 'finished', is_ranked: false })).toBe(false);
    expect(canDisplayRoomCode({ status: 'finished', is_ranked: true })).toBe(false);
  });

  it('allows friendly join ONLY for friendly online rooms and blocks offline & ranked codes', () => {
    expect(
      validateRoomModeForJoin({ game_mode: 'online', is_ranked: false }, 'friendly'),
    ).toEqual({ ok: true });

    expect(
      validateRoomModeForJoin({ game_mode: 'offline', is_ranked: false }, 'friendly'),
    ).toEqual({ ok: false, error: INVALID_ROOM_CODE_MODE_ERROR });

    expect(
      validateRoomModeForJoin({ game_mode: 'online', is_ranked: true }, 'friendly'),
    ).toEqual({ ok: false, error: INVALID_ROOM_CODE_MODE_ERROR });
  });

  it('allows offline join ONLY for offline rooms and blocks friendly & ranked codes', () => {
    expect(
      validateRoomModeForJoin({ game_mode: 'offline', is_ranked: false }, 'offline'),
    ).toEqual({ ok: true });

    expect(
      validateRoomModeForJoin({ game_mode: 'online', is_ranked: false }, 'offline'),
    ).toEqual({ ok: false, error: INVALID_ROOM_CODE_MODE_ERROR });

    expect(
      validateRoomModeForJoin({ game_mode: 'online', is_ranked: true }, 'offline'),
    ).toEqual({ ok: false, error: INVALID_ROOM_CODE_MODE_ERROR });
  });
});
