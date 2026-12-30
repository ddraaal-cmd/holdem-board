import type { User } from '@supabase/supabase-js';
import type { AuthAccountState, PlayerProfile, SocialProvider } from '../types/game';

const PENDING_LINK_PROVIDER_KEY = 'pocket_arena_pending_link_provider';

export interface OAuthCallbackErrorInfo {
  error: string;
  errorCode: string;
  errorDescription: string;
  isIdentityAlreadyExists: boolean;
}

/**
 * Derives canonical guest vs linked permanent member state from Supabase Auth `User`
 * and `player_profiles`.
 */
export function deriveAuthAccountState(
  user: User | null,
  profile: PlayerProfile | null,
): AuthAccountState {
  const hasGuestTag = Boolean(profile?.nickname && profile.nickname.includes('#'));

  if (!user) {
    return {
      userId: null,
      isGuest: true,
      linkedProvider: null,
      hasGuestTag,
    };
  }

  const identities = Array.isArray(user.identities) ? user.identities : [];
  let linkedProvider: SocialProvider | null = null;

  for (const identity of identities) {
    if (identity.provider === 'kakao' || identity.provider === 'google') {
      linkedProvider = identity.provider;
      break;
    }
  }

  if (!linkedProvider) {
    const appProvider = user.app_metadata?.provider;
    if (appProvider === 'kakao' || appProvider === 'google') {
      linkedProvider = appProvider;
    } else if (Array.isArray(user.app_metadata?.providers)) {
      const found = user.app_metadata.providers.find(
        (p): p is SocialProvider => p === 'kakao' || p === 'google',
      );
      if (found) linkedProvider = found;
    }
  }

  const isGuest = linkedProvider === null && user.is_anonymous !== false;

  return {
    userId: user.id,
    isGuest,
    linkedProvider,
    hasGuestTag,
  };
}

export function formatProviderLabel(provider: SocialProvider | null): string {
  if (provider === 'kakao') return '카카오';
  if (provider === 'google') return '구글';
  return '소셜';
}

export function stripGuestTag(nickname: string | null | undefined): string {
  if (!nickname) return '';
  const idx = nickname.indexOf('#');
  return (idx >= 0 ? nickname.slice(0, idx) : nickname).trim();
}

export function isIdentityAlreadyExistsError(message?: string | null, code?: string | null): boolean {
  const combined = `${code ?? ''} ${message ?? ''}`.toLowerCase();
  return (
    combined.includes('identity_already_exists') ||
    combined.includes('identity is already linked') ||
    combined.includes('already linked to another user') ||
    combined.includes('already exists')
  );
}

/**
 * Inspects URL query/hash parameters after an OAuth redirect callback (`linkIdentity` / `signInWithOAuth`).
 */
export function extractOAuthCallbackError(
  search: string,
  hash: string,
): OAuthCallbackErrorInfo | null {
  const searchParams = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const hashParams = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);

  const error = searchParams.get('error') ?? hashParams.get('error') ?? '';
  const errorCode = searchParams.get('error_code') ?? hashParams.get('error_code') ?? '';
  const errorDescription =
    searchParams.get('error_description') ?? hashParams.get('error_description') ?? '';

  if (!error && !errorCode && !errorDescription) {
    return null;
  }

  return {
    error,
    errorCode,
    errorDescription,
    isIdentityAlreadyExists: isIdentityAlreadyExistsError(
      `${error} ${errorDescription}`,
      errorCode,
    ),
  };
}

export function savePendingLinkProvider(provider: SocialProvider): void {
  try {
    window.sessionStorage.setItem(PENDING_LINK_PROVIDER_KEY, provider);
  } catch {
    // ignore private browsing storage quota restrictions
  }
}

export function popPendingLinkProvider(): SocialProvider | null {
  try {
    const raw = window.sessionStorage.getItem(PENDING_LINK_PROVIDER_KEY);
    window.sessionStorage.removeItem(PENDING_LINK_PROVIDER_KEY);
    return raw === 'kakao' || raw === 'google' ? raw : null;
  } catch {
    return null;
  }
}

export function clearPendingLinkProvider(): void {
  try {
    window.sessionStorage.removeItem(PENDING_LINK_PROVIDER_KEY);
  } catch {
    // ignore
  }
}
