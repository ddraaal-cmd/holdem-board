import { describe, expect, it } from 'vitest';
import {
  formatCooldownRemaining,
  getNicknameCooldownInfo,
  mapNicknameErrorMessage,
  NICKNAME_COOLDOWN_MS,
  validateNicknameClient,
} from './nicknamePolicy';

describe('nicknamePolicy', () => {
  it('validates nickname length (2~12 chars), blank strings, and control chars', () => {
    expect(validateNicknameClient('  민수  ')).toEqual({
      valid: true,
      cleaned: '민수',
      errorMessage: null,
    });
    expect(validateNicknameClient('PocketKing12').valid).toBe(true);
    expect(validateNicknameClient('A').valid).toBe(false);
    expect(validateNicknameClient('   ').valid).toBe(false);
    expect(validateNicknameClient('1234567890123').valid).toBe(false);
    expect(validateNicknameClient('민수\n해킹').valid).toBe(false);
  });

  it('allows immediate setup when nicknameUpdatedAt is null', () => {
    const info = getNicknameCooldownInfo(null, Date.now());
    expect(info.isActive).toBe(false);
    expect(info.remainingMs).toBe(0);
  });

  it('computes 7-day cooldown accurately and expires after 7 days', () => {
    const baseMs = new Date('2026-01-01T00:00:00.000Z').getTime();
    const updatedIso = new Date(baseMs).toISOString();

    // 2 days 5 hours remaining
    const nowDuring = baseMs + NICKNAME_COOLDOWN_MS - (2 * 24 + 5) * 60 * 60 * 1000;
    const activeInfo = getNicknameCooldownInfo(updatedIso, nowDuring);
    expect(activeInfo.isActive).toBe(true);
    expect(activeInfo.remainingLabel).toBe('2일 5시간 후');

    // Exactly at 7 days -> unlocked
    const expiredInfo = getNicknameCooldownInfo(updatedIso, baseMs + NICKNAME_COOLDOWN_MS);
    expect(expiredInfo.isActive).toBe(false);
  });

  it('formats sub-day cooldown cleanly', () => {
    expect(formatCooldownRemaining(3 * 60 * 60 * 1000 + 25 * 60 * 1000)).toBe('3시간 25분 후');
    expect(formatCooldownRemaining(45 * 1000)).toBe('1분 후');
  });

  it('maps server error codes to clear Korean messages', () => {
    expect(mapNicknameErrorMessage('DUPLICATE_NICKNAME')).toContain('이미 다른 플레이어');
    expect(mapNicknameErrorMessage('IN_ACTIVE_GAME')).toContain('진행 중');
    expect(mapNicknameErrorMessage('INVALID_NICKNAME')).toContain('2~12자');
    const now = Date.now();
    const future = new Date(now + 26 * 60 * 60 * 1000).toISOString();
    expect(mapNicknameErrorMessage('COOLDOWN_ACTIVE', future, now)).toContain('1일 2시간 후');
  });
});
