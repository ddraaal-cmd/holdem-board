import { useEffect, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  PartyPopper,
  ShieldCheck,
  Sparkles,
  UserCheck,
  X,
} from 'lucide-react';
import type { PromoteLinkedNicknameResult, SocialProvider } from '../types/game';
import {
  NICKNAME_MAX_LENGTH,
  NICKNAME_MIN_LENGTH,
  validateNicknameClient,
} from '../lib/nicknamePolicy';
import { formatProviderLabel } from '../utils/authHelper';

function KakaoBubbleIcon({ className = 'w-5 h-5' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        fill="#191919"
        d="M12 3.2C6.8 3.2 2.6 6.53 2.6 10.63c0 2.64 1.75 4.96 4.39 6.27l-1.12 4.08c-.09.33.29.6.57.41l4.86-3.22c.23.02.47.04.7.04 5.2 0 9.4-3.33 9.4-7.58C21.4 6.53 17.2 3.2 12 3.2Z"
      />
    </svg>
  );
}

function GoogleGIcon({ className = 'w-5 h-5' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path
        fill="#4285F4"
        d="M21.8 12.23c0-.72-.06-1.42-.18-2.09H12v3.96h5.5a4.7 4.7 0 0 1-2.04 3.09v2.57h3.3c1.93-1.78 3.04-4.4 3.04-7.53Z"
      />
      <path
        fill="#34A853"
        d="M12 22c2.76 0 5.07-.91 6.76-2.47l-3.3-2.57c-.92.62-2.09.98-3.46.98-2.66 0-4.91-1.8-5.72-4.21H2.87v2.65A10.22 10.22 0 0 0 12 22Z"
      />
      <path
        fill="#FBBC05"
        d="M6.28 13.73A6.15 6.15 0 0 1 5.96 12c0-.6.11-1.19.32-1.73V7.62H2.87A10.22 10.22 0 0 0 1.8 12c0 1.65.4 3.21 1.07 4.38l3.41-2.65Z"
      />
      <path
        fill="#EA4335"
        d="M12 6.06c1.5 0 2.85.52 3.91 1.53l2.93-2.93C17.06 3 14.75 2 12 2A10.22 10.22 0 0 0 2.87 7.62l3.41 2.65C7.09 7.86 9.34 6.06 12 6.06Z"
      />
    </svg>
  );
}

// ============================================================================
// 1. Common Social Account Link / Existing Sign-In Modal
// ============================================================================

export type AccountLinkModalMode = 'link' | 'signin';

interface AccountLinkModalProps {
  isOpen: boolean;
  mode?: AccountLinkModalMode;
  onLinkSocial: (provider: SocialProvider) => Promise<{ ok: boolean; error?: string }>;
  onSignInSocial: (provider: SocialProvider) => Promise<{ ok: boolean; error?: string }>;
  onClose: () => void;
}

export function AccountLinkModal({
  isOpen,
  mode = 'link',
  onLinkSocial,
  onSignInSocial,
  onClose,
}: AccountLinkModalProps) {
  const [activeMode, setActiveMode] = useState<AccountLinkModalMode>(mode);
  const [loadingProvider, setLoadingProvider] = useState<SocialProvider | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setActiveMode(mode);
    setLoadingProvider(null);
    setErrorMsg(null);
  }, [isOpen, mode]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !loadingProvider) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, loadingProvider, onClose]);

  if (!isOpen) return null;

  const isLinkMode = activeMode === 'link';

  const handleProviderClick = async (provider: SocialProvider) => {
    setErrorMsg(null);
    setLoadingProvider(provider);
    try {
      const res = isLinkMode ? await onLinkSocial(provider) : await onSignInSocial(provider);
      if (!res.ok) {
        setLoadingProvider(null);
        if (res.error) {
          setErrorMsg(res.error);
        } else {
          onClose();
        }
      }
    } catch {
      setLoadingProvider(null);
      setErrorMsg('소셜 인증 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#020a0d]/82 backdrop-blur-sm p-4 pb-[var(--safe-bottom-netlify)]"
      onClick={() => {
        if (!loadingProvider) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="account-link-modal-title"
    >
      <div
        className="w-full max-w-sm rounded-2xl arena-elevated shadow-[0_24px_64px_rgba(0,0,0,0.75)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 py-3.5 border-b border-white/10 bg-[#061317]/65 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-400/30 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-4 h-4 text-emerald-300" />
            </div>
            <div className="min-w-0">
              <h2
                id="account-link-modal-title"
                className="text-sm sm:text-base font-extrabold text-slate-50 leading-tight truncate"
              >
                {isLinkMode ? '계정 연동 · 기록 영구 저장' : '기존 기록 불러오기'}
              </h2>
              {!isLinkMode && (
                <p className="text-[11px] text-slate-400 mt-0.5 truncate">
                  이미 연동한 소셜 계정으로 이어하기
                </p>
              )}
            </div>
          </div>

          <button
            type="button"
            disabled={Boolean(loadingProvider)}
            onClick={onClose}
            aria-label="닫기"
            className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white flex items-center justify-center disabled:opacity-40 touch-manipulation transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-4">
          {/* 3-Line Benefits Summary (Link Mode ONLY) */}
          {isLinkMode && (
            <div className="rounded-xl arena-inset p-3.5 space-y-2 text-xs text-slate-200">
              <div className="flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                <span className="font-semibold leading-snug">
                  ① #태그 제거 · 순수 고유 닉네임 평생 소유
                </span>
              </div>
              <div className="flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-[#D4B982] shrink-0 mt-0.5" />
                <span className="font-semibold leading-snug">
                  ② LP · 18종 훈장 · 신의 시선 티켓 영구 보존
                </span>
              </div>
              <div className="flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-300 shrink-0 mt-0.5" />
                <span className="font-semibold leading-snug">③ 폰·PC 어디서든 이어하기</span>
              </div>
            </div>
          )}

          {errorMsg && (
            <div className="rounded-xl bg-rose-950/70 border border-rose-500/35 px-3 py-2 text-xs text-rose-200 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span className="leading-snug">{errorMsg}</span>
            </div>
          )}

          {/* Official Kakao (#FEE500) & Google (#FFFFFF) OAuth Buttons */}
          <div className="space-y-2.5">
            <button
              type="button"
              disabled={Boolean(loadingProvider)}
              onClick={() => void handleProviderClick('kakao')}
              className="w-full min-h-[46px] px-4 py-2.5 rounded-xl bg-[#FEE500] hover:bg-[#F5DC00] text-[#191919] font-extrabold text-sm shadow-md shadow-black/40 flex items-center justify-center gap-2.5 active:scale-[0.99] disabled:opacity-60 touch-manipulation transition"
            >
              {loadingProvider === 'kakao' ? (
                <Loader2 className="w-4 h-4 animate-spin text-[#191919]" />
              ) : (
                <KakaoBubbleIcon className="w-5 h-5 shrink-0" />
              )}
              <span>{isLinkMode ? '카카오로 기록 저장' : '카카오로 기존 기록 불러오기'}</span>
            </button>

            <button
              type="button"
              disabled={Boolean(loadingProvider)}
              onClick={() => void handleProviderClick('google')}
              className="w-full min-h-[46px] px-4 py-2.5 rounded-xl bg-white hover:bg-slate-100 text-slate-900 font-extrabold text-sm border border-slate-200 shadow-md shadow-black/40 flex items-center justify-center gap-2.5 active:scale-[0.99] disabled:opacity-60 touch-manipulation transition"
            >
              {loadingProvider === 'google' ? (
                <Loader2 className="w-4 h-4 animate-spin text-slate-700" />
              ) : (
                <GoogleGIcon className="w-5 h-5 shrink-0" />
              )}
              <span>{isLinkMode ? '구글로 기록 저장' : '구글로 기존 기록 불러오기'}</span>
            </button>
          </div>

          {/* Toggle between Link New Account vs Load Existing Linked Account */}
          <div className="text-center pt-0.5">
            <button
              type="button"
              disabled={Boolean(loadingProvider)}
              onClick={() => {
                setErrorMsg(null);
                setActiveMode(isLinkMode ? 'signin' : 'link');
              }}
              className="text-[11px] font-semibold text-slate-400 hover:text-emerald-200 underline underline-offset-4 touch-manipulation transition"
            >
              {isLinkMode
                ? '이미 연동한 계정이 있나요? 기존 기록 불러오기'
                : '현재 게스트 기록을 새로 연동하기'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// 2. Existing Account Collision (`identity_already_exists`) Confirmation Modal
// ============================================================================

interface ExistingAccountConfirmModalProps {
  isOpen: boolean;
  provider: SocialProvider | null;
  onConfirmSwitch: (provider: SocialProvider) => Promise<{ ok: boolean; error?: string }>;
  onClose: () => void;
}

export function ExistingAccountConfirmModal({
  isOpen,
  provider,
  onConfirmSwitch,
  onClose,
}: ExistingAccountConfirmModalProps) {
  const [isSwitching, setIsSwitching] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setIsSwitching(false);
    setErrorMsg(null);
  }, [isOpen]);

  if (!isOpen) return null;

  const handleConfirm = async (targetProvider: SocialProvider) => {
    setErrorMsg(null);
    setIsSwitching(true);
    try {
      const res = await onConfirmSwitch(targetProvider);
      if (!res.ok) {
        setIsSwitching(false);
        setErrorMsg(res.error ?? '기존 계정 전환에 실패했습니다.');
      }
    } catch {
      setIsSwitching(false);
      setErrorMsg('기존 계정 전환 중 오류가 발생했습니다.');
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[#020a0d]/82 backdrop-blur-sm p-4 pb-[var(--safe-bottom-netlify)]"
      onClick={() => {
        if (!isSwitching) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="existing-account-modal-title"
    >
      <div
        className="w-full max-w-sm rounded-2xl arena-elevated shadow-[0_24px_64px_rgba(0,0,0,0.75)] p-5 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#D4B982]/14 border border-[#D4B982]/35 flex items-center justify-center shrink-0">
            <UserCheck className="w-5 h-5 text-[#D4B982]" />
          </div>
          <div className="min-w-0">
            <h2
              id="existing-account-modal-title"
              className="text-base font-extrabold text-slate-50 leading-snug"
            >
              이미 저장된 포켓 아레나 계정이 있습니다
            </h2>
            <p className="text-xs text-slate-300 mt-1.5 leading-relaxed">
              이 {provider ? `${formatProviderLabel(provider)} ` : '소셜 '}계정에 연결된 기존
              기록을 불러올까요? 현재 기기의 임시 게스트 세션은 종료됩니다.
            </p>
          </div>
        </div>

        {errorMsg && (
          <div className="rounded-xl bg-rose-950/70 border border-rose-500/35 px-3 py-2 text-xs text-rose-200">
            {errorMsg}
          </div>
        )}

        {provider ? (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={isSwitching}
              onClick={onClose}
              className="min-h-[44px] rounded-xl bg-white/[0.06] hover:bg-white/[0.11] border border-white/10 text-slate-200 font-bold text-sm active:scale-[0.98] disabled:opacity-45 touch-manipulation transition"
            >
              취소
            </button>
            <button
              type="button"
              disabled={isSwitching}
              onClick={() => void handleConfirm(provider)}
              className="min-h-[44px] rounded-xl arena-cta-emerald font-black text-sm disabled:opacity-50 touch-manipulation transition inline-flex items-center justify-center gap-1.5"
            >
              {isSwitching && <Loader2 className="w-4 h-4 animate-spin" />}
              <span>기존 기록 불러오기</span>
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            <button
              type="button"
              disabled={isSwitching}
              onClick={() => void handleConfirm('kakao')}
              className="w-full min-h-[44px] rounded-xl bg-[#FEE500] text-[#191919] font-extrabold text-sm flex items-center justify-center gap-2 touch-manipulation"
            >
              <KakaoBubbleIcon className="w-4 h-4" />
              <span>카카오 기존 기록 불러오기</span>
            </button>
            <button
              type="button"
              disabled={isSwitching}
              onClick={() => void handleConfirm('google')}
              className="w-full min-h-[44px] rounded-xl bg-white text-slate-900 font-extrabold text-sm flex items-center justify-center gap-2 touch-manipulation"
            >
              <GoogleGIcon className="w-4 h-4" />
              <span>구글 기존 기록 불러오기</span>
            </button>
            <button
              type="button"
              disabled={isSwitching}
              onClick={onClose}
              className="w-full min-h-[40px] rounded-xl bg-white/[0.06] border border-white/10 text-slate-300 font-bold text-xs touch-manipulation"
            >
              취소
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// 3. Post-Link Pure Nickname Conflict Modal (Warm Celebratory Tone)
// ============================================================================

interface LinkedNicknameConflictModalProps {
  isOpen: boolean;
  attemptedNickname: string;
  onResolve: (newNickname: string) => Promise<PromoteLinkedNicknameResult>;
  onClose?: () => void;
}

export function LinkedNicknameConflictModal({
  isOpen,
  attemptedNickname,
  onResolve,
}: LinkedNicknameConflictModalProps) {
  const [inputValue, setInputValue] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [hintMessage, setHintMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setInputValue('');
    setHintMessage(null);
    setIsSubmitting(false);
  }, [isOpen, attemptedNickname]);

  if (!isOpen) return null;

  const trimmedLength = inputValue.trim().length;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;

    const validation = validateNicknameClient(inputValue);
    if (!validation.valid) {
      setHintMessage(validation.errorMessage);
      return;
    }

    setHintMessage(null);
    setIsSubmitting(true);
    try {
      const res = await onResolve(validation.cleaned);
      if (res.ok) return;

      if (res.status === 'conflict') {
        setHintMessage(
          `'${validation.cleaned}'도 이미 사용 중인 닉네임이에요. 다른 나만의 고유 닉네임을 입력해 주세요.`,
        );
      } else {
        setHintMessage('사용할 수 없는 닉네임입니다. # 없이 2~12자로 입력해 주세요.');
      }
    } catch {
      setHintMessage('잠시 후 다시 시도해 주세요.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[#020a0d]/84 backdrop-blur-sm p-4 pb-[var(--safe-bottom-netlify)]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="linked-nickname-conflict-title"
    >
      <div className="w-full max-w-sm rounded-2xl arena-elevated border-[#D4B982]/40 p-5 shadow-[0_24px_64px_rgba(0,0,0,0.78)] space-y-4">
        {/* Celebratory Header */}
        <div className="flex flex-col items-center text-center space-y-2.5">
          <div className="relative w-13 h-13 rounded-xl bg-emerald-500/14 border border-[#D4B982]/45 flex items-center justify-center">
            <PartyPopper className="w-6 h-6 text-[#D4B982]" />
            <Sparkles className="w-3.5 h-3.5 text-emerald-300 absolute -top-1.5 -right-1.5 animate-pulse" />
          </div>

          <div className="space-y-1.5">
            <h2
              id="linked-nickname-conflict-title"
              className="text-base font-extrabold text-[#D4B982] leading-snug"
            >
              계정 연동 완료!
            </h2>
            <p className="text-xs text-slate-200 leading-relaxed">
              기존 LP와 훈장은 안전하게 저장되었어요. 다만{' '}
              <strong className="text-[#D4B982] font-extrabold">
                {attemptedNickname || '기존 닉네임'}
              </strong>
              은 다른 고정 멤버가 먼저 사용 중이라,{' '}
              <strong className="text-emerald-300 font-bold">#태그 없이 평생 쓸</strong> 나만의
              고유 닉네임을 정해 주세요.
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label
                htmlFor="linked-pure-nickname-input"
                className="text-xs font-bold text-slate-200"
              >
                나만의 고유 닉네임 ({NICKNAME_MIN_LENGTH}~{NICKNAME_MAX_LENGTH}자)
              </label>
              <span className="text-[11px] font-mono text-slate-400">
                {trimmedLength} / {NICKNAME_MAX_LENGTH}
              </span>
            </div>
            <input
              id="linked-pure-nickname-input"
              type="text"
              autoFocus
              value={inputValue}
              onChange={(e) => {
                setInputValue(e.target.value.replace(/#/g, ''));
                if (hintMessage) setHintMessage(null);
              }}
              maxLength={NICKNAME_MAX_LENGTH}
              disabled={isSubmitting}
              autoComplete="off"
              placeholder="예: 한강에이스, RiverKing"
              className="w-full rounded-xl arena-inset px-3.5 py-2.5 text-base text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-400/60 focus:ring-2 focus:ring-emerald-400/20 disabled:opacity-50"
            />
          </div>

          {hintMessage && (
            <div className="rounded-xl bg-[#D4B982]/14 border border-[#D4B982]/35 px-3 py-2 text-xs text-[#f3e6c8] leading-snug">
              {hintMessage}
            </div>
          )}

          <button
            type="submit"
            disabled={isSubmitting || trimmedLength < NICKNAME_MIN_LENGTH}
            className="w-full min-h-[46px] py-2.5 rounded-xl arena-cta-emerald font-black text-sm disabled:opacity-40 disabled:pointer-events-none touch-manipulation transition inline-flex items-center justify-center gap-2"
          >
            {isSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
            <span>{isSubmitting ? '확인 중...' : '이 고유 닉네임으로 평생 소유하기'}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
