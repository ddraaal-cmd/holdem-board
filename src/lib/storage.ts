import type { StoredSession } from '../types/game';

const SESSION_KEY = 'holdem_board_session_v1';
const NICKNAME_KEY = 'holdem_board_nickname_v1';

export function loadStoredSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSession> | null;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.roomCode === 'string' &&
      typeof parsed.nickname === 'string' &&
      typeof parsed.userId === 'string' &&
      parsed.roomCode.trim().length > 0 &&
      parsed.nickname.trim().length > 0 &&
      parsed.userId.trim().length > 0
    ) {
      return {
        roomCode: parsed.roomCode.trim().toUpperCase(),
        nickname: parsed.nickname,
        userId: parsed.userId,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function saveStoredSession(session: StoredSession): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    localStorage.setItem(NICKNAME_KEY, session.nickname);
  } catch {
    // ignore quota errors
  }
}

export function clearStoredSession(): void {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore
  }
}

export function loadLastNickname(): string {
  try {
    return localStorage.getItem(NICKNAME_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveLastNickname(nickname: string): void {
  try {
    const clean = nickname.trim();
    if (clean) {
      localStorage.setItem(NICKNAME_KEY, clean);
    }
  } catch {
    // ignore quota errors
  }
}
