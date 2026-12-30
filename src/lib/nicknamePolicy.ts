export const NICKNAME_MIN_LENGTH = 2;
export const NICKNAME_MAX_LENGTH = 12;
export const NICKNAME_COOLDOWN_DAYS = 7;
export const NICKNAME_COOLDOWN_MS = NICKNAME_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;

export type NicknameErrorCode =
  | 'AUTH_REQUIRED'
  | 'INVALID_NICKNAME'
  | 'HASH_NOT_ALLOWED'
  | 'FORBIDDEN_NICKNAME'
  | 'IN_ACTIVE_GAME'
  | 'COOLDOWN_ACTIVE'
  | 'DUPLICATE_NICKNAME'
  | 'SAME_NICKNAME'
  | 'SOCIAL_LINK_REQUIRED'
  | 'NOT_GUEST_USER'
  | 'UNKNOWN_ERROR';

export interface NicknameValidationResult {
  valid: boolean;
  cleaned: string;
  errorMessage: string | null;
}

export interface NicknameCooldownInfo {
  isActive: boolean;
  nextAvailableAt: Date | null;
  remainingMs: number;
  remainingLabel: string;
  nextDateLabel: string;
}

const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;

const BLOCKED_NICKNAME_WORDS = [
  'admin',
  'administrator',
  'moderator',
  'system',
  'support',
  '운영자',
  '관리자',
  '어드민',
  '포켓아레나',
  'pocketarena',
  '시발',
  '씨발',
  '개새끼',
  '병신',
  '지랄',
  '존나',
  '좆',
  '창녀',
  '느금마',
  'fuck',
  'shit',
  'bitch',
  'asshole',
] as const;

export function validateNicknameClient(raw: string): NicknameValidationResult {
  const cleaned = raw.trim();
  if (!cleaned || cleaned.replace(/\s+/g, '').length === 0) {
    return {
      valid: false,
      cleaned,
      errorMessage: '닉네임을 입력해 주세요. (공백만 입력 불가)',
    };
  }
  if (cleaned.includes('#')) {
    return {
      valid: false,
      cleaned,
      errorMessage: '닉네임에는 # 문자를 사용할 수 없습니다.',
    };
  }
  if (CONTROL_CHAR_REGEX.test(cleaned)) {
    return {
      valid: false,
      cleaned,
      errorMessage: '사용할 수 없는 특수 제어 문자가 포함되어 있습니다.',
    };
  }
  if (cleaned.length < NICKNAME_MIN_LENGTH || cleaned.length > NICKNAME_MAX_LENGTH) {
    return {
      valid: false,
      cleaned,
      errorMessage: `닉네임은 앞뒤 공백 제외 ${NICKNAME_MIN_LENGTH}~${NICKNAME_MAX_LENGTH}자로 입력해 주세요.`,
    };
  }

  const lower = cleaned.toLowerCase();
  const compact = lower.replace(/[\s_.-]+/g, '');
  if (BLOCKED_NICKNAME_WORDS.some((w) => lower.includes(w) || compact.includes(w))) {
    return {
      valid: false,
      cleaned,
      errorMessage: '사용할 수 없는 단어가 포함되어 있습니다. 다른 닉네임을 입력해 주세요.',
    };
  }

  return {
    valid: true,
    cleaned,
    errorMessage: null,
  };
}

export function formatCooldownRemaining(remainingMs: number): string {
  const safeMs = Math.max(0, remainingMs);
  if (safeMs <= 0) return '지금 변경 가능';

  const totalMinutes = Math.ceil(safeMs / (60 * 1000));
  const totalHours = Math.floor(totalMinutes / 60);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  const minutes = totalMinutes % 60;

  if (days >= 1) {
    return `${days}일 ${hours}시간 후`;
  }
  if (hours >= 1) {
    return minutes > 0 ? `${hours}시간 ${minutes}분 후` : `${hours}시간 후`;
  }
  return `${Math.max(1, minutes)}분 후`;
}

export function formatNextAvailableDate(date: Date): string {
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${month}월 ${day}일 ${hh}:${mm}`;
}

export function getNicknameCooldownInfo(
  nicknameUpdatedAt: string | null | undefined,
  nowMs: number,
  explicitNextAvailableAt?: string | null,
): NicknameCooldownInfo {
  let targetMs: number | null = null;

  if (explicitNextAvailableAt) {
    const parsed = new Date(explicitNextAvailableAt).getTime();
    if (Number.isFinite(parsed)) {
      targetMs = parsed;
    }
  } else if (nicknameUpdatedAt) {
    const updatedMs = new Date(nicknameUpdatedAt).getTime();
    if (Number.isFinite(updatedMs)) {
      targetMs = updatedMs + NICKNAME_COOLDOWN_MS;
    }
  }

  if (targetMs === null) {
    return {
      isActive: false,
      nextAvailableAt: null,
      remainingMs: 0,
      remainingLabel: '',
      nextDateLabel: '',
    };
  }

  const remainingMs = targetMs - nowMs;
  if (remainingMs <= 0) {
    return {
      isActive: false,
      nextAvailableAt: null,
      remainingMs: 0,
      remainingLabel: '',
      nextDateLabel: '',
    };
  }

  const nextAvailableAt = new Date(targetMs);
  return {
    isActive: true,
    nextAvailableAt,
    remainingMs,
    remainingLabel: formatCooldownRemaining(remainingMs),
    nextDateLabel: formatNextAvailableDate(nextAvailableAt),
  };
}

export function mapNicknameErrorMessage(
  code?: string | null,
  nextAvailableAt?: string | null,
  nowMs: number = Date.now(),
): string {
  switch (code) {
    case 'DUPLICATE_NICKNAME':
      return '이미 다른 플레이어가 사용 중인 닉네임입니다. 다른 이름을 입력해 주세요.';
    case 'IN_ACTIVE_GAME':
      return '게임 진행 중이거나 랭크 매칭 대기 중에는 닉네임을 변경할 수 없습니다.';
    case 'COOLDOWN_ACTIVE': {
      const info = getNicknameCooldownInfo(null, nowMs, nextAvailableAt);
      if (info.isActive) {
        return `닉네임은 7일에 한 번만 변경할 수 있습니다. (다음 변경 가능: ${info.remainingLabel})`;
      }
      return '닉네임은 7일에 한 번만 변경할 수 있습니다.';
    }
    case 'HASH_NOT_ALLOWED':
      return '닉네임에는 # 문자를 사용할 수 없습니다.';
    case 'FORBIDDEN_NICKNAME':
      return '사용할 수 없는 단어가 포함되어 있습니다. 다른 닉네임을 입력해 주세요.';
    case 'INVALID_NICKNAME':
      return `닉네임은 앞뒤 공백 제외 ${NICKNAME_MIN_LENGTH}~${NICKNAME_MAX_LENGTH}자로 입력해 주세요.`;
    case 'SOCIAL_LINK_REQUIRED':
      return '카카오 또는 구글 연동 완료 후 고유 닉네임을 소유할 수 있습니다.';
    case 'SAME_NICKNAME':
      return '현재 사용 중인 닉네임과 동일합니다.';
    case 'AUTH_REQUIRED':
      return '로그인이 필요합니다. 잠시 후 다시 시도해 주세요.';
    default:
      return '닉네임 변경에 실패했습니다. 잠시 후 다시 시도해 주세요.';
  }
}
