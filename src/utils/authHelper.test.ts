import { describe, expect, it } from 'vitest';
import type { User } from '@supabase/supabase-js';
import type { PlayerProfile } from '../types/game';
import {
  deriveAuthAccountState,
  extractOAuthCallbackError,
  formatProviderLabel,
  isIdentityAlreadyExistsError,
  stripGuestTag,
} from './authHelper';
import { validateNicknameClient } from '../lib/nicknamePolicy';

function makeUser(overrides: Partial<User>): User {
  return {
    id: 'user-1',
    app_metadata: {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: new Date().toISOString(),
    ...overrides,
  } as User;
}

function makeProfile(nickname: string): PlayerProfile {
  return {
    user_id: 'user-1',
    nickname,
    lp: 1000,
    games_played: 0,
    first_place_count: 0,
    top3_count: 0,
    equipped_badge_id: null,
    current_win_streak: 0,
    best_win_streak: 0,
    god_eye_tickets: 0,
    last_first_win_reward_date: null,
    nickname_updated_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

describe('Step 3-7: Guest #Tag & Kakao/Google Social Link Auth Helpers', () => {
  it('detects anonymous guest vs Kakao/Google linked permanent member accurately', () => {
    const anonUser = makeUser({ is_anonymous: true, identities: [] });
    const guestState = deriveAuthAccountState(anonUser, makeProfile('타짜#4821'));
    expect(guestState.isGuest).toBe(true);
    expect(guestState.linkedProvider).toBeNull();
    expect(guestState.hasGuestTag).toBe(true);

    const kakaoLinkedUser = makeUser({
      is_anonymous: false,
      identities: [
        {
          id: 'id-1',
          identity_id: 'id-1',
          user_id: 'user-1',
          provider: 'kakao',
          identity_data: {},
        },
      ],
    });
    const kakaoState = deriveAuthAccountState(kakaoLinkedUser, makeProfile('타짜#4821'));
    expect(kakaoState.isGuest).toBe(false);
    expect(kakaoState.linkedProvider).toBe('kakao');
    expect(kakaoState.hasGuestTag).toBe(true);

    const googlePromotedUser = makeUser({
      is_anonymous: false,
      app_metadata: { provider: 'google', providers: ['google'] },
      identities: [],
    });
    const googleState = deriveAuthAccountState(googlePromotedUser, makeProfile('타짜'));
    expect(googleState.isGuest).toBe(false);
    expect(googleState.linkedProvider).toBe('google');
    expect(googleState.hasGuestTag).toBe(false);
  });

  it('detects identity_already_exists from both OAuth query and hash callbacks', () => {
    const queryErr = extractOAuthCallbackError(
      '?error=server_error&error_code=identity_already_exists&error_description=Identity+is+already+linked+to+another+user',
      '',
    );
    expect(queryErr?.isIdentityAlreadyExists).toBe(true);

    const hashErr = extractOAuthCallbackError(
      '',
      '#error=identity_already_exists&error_description=Identity+already+exists',
    );
    expect(hashErr?.isIdentityAlreadyExists).toBe(true);

    expect(extractOAuthCallbackError('', '')).toBeNull();
    expect(isIdentityAlreadyExistsError('Identity is already linked to another user')).toBe(true);
  });

  it('forbids # character and reserved words in base/permanent nicknames', () => {
    expect(validateNicknameClient('타짜').valid).toBe(true);
    expect(validateNicknameClient('타짜#1234').valid).toBe(false);
    expect(validateNicknameClient('admin').valid).toBe(false);
    expect(stripGuestTag('타짜#4821')).toBe('타짜');
    expect(stripGuestTag('타짜')).toBe('타짜');
    expect(formatProviderLabel('kakao')).toBe('카카오');
    expect(formatProviderLabel('google')).toBe('구글');
  });
});
