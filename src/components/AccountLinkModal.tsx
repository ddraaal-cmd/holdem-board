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
          // e.g. identity_already_exists triggered ExistingAccountConfirmModal cleanly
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 pb-[calc(4rem+env(safe-area-inset-bottom))]"
      onClick={() => {
        if (!loadingProvider) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="account-link-modal-title"
    >
      <div
        className="w-full max-w-sm rounded-3xl bg-gradient-to-b from-slate-900 via-slate-900 to-emerald-950/90 border border-amber-400/50 p-5 shadow-2xl shadow-black/85 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-2xl bg-amber-400/15 border border-amber-400/45 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5 text-amber-300" />
            </div>
            <div>
              <h2
                id="account-link-modal-title"
                className="text-base font-black text-slate-50 leading-tight"
              >
                {isLinkMode ? '계정 연동 · 기록 영구 저장' : '기존 기록 불러오기'}
              </h2>
              <p className="text-[11px] text-slate-400 mt-0.5">
                {isLinkMode
                  ? '3초 연동으로 지금 기록을 평생 내 것으로'
                  : '이미 연동한 소셜 계정으로 이어하기'}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={Boolean(loadingProvider)}
            onClick={onClose}
            aria-label="닫기"
            className="p-1.5 rounded-xl bg-slate-800/80 text-slate-400 hover:text-slate-200 disabled:opacity-40 touch-manipulation"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 3-Line Benefits Summary (Link Mode) OR Sign-in Description */}
        {isLinkMode ? (
          <div className="rounded-2xl bg-slate-950/80 border border-emerald-700/45 p-3.5 space-y-2 text-xs text-slate-200">
            <div className="flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              <span className="font-semibold leading-snug">
                ① #태그 제거 · 순수 고유 닉네임 평생 소유
              </span>
            </div>
            <div className="flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
              <span className="font-semibold leading-snug">
                ② LP · 18종 훈장 · 신의 시선 티켓 영구 보존
              </span>
            </div>
            <div className="flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-sky-300 shrink-0 mt-0.5" />
              <span className="font-semibold leading-snug">③ 폰·PC 어디서든 이어하기</span>
            </div>
          </div>
        ) : (
          <div className="rounded-2xl bg-slate-950/80 border border-slate-700/70 p-3.5 text-xs text-slate-300 leading-relaxed">
            이전에 카카오 또는 구글로 연동해 둔 계정이 있다면 아래에서 로그인해 LP, 공식 훈장,
            고유 닉네임을 그대로 불러올 수 있습니다.
          </div>
        )}

        {errorMsg && (
          <div className="rounded-xl bg-rose-950/75 border border-rose-500/45 px-3 py-2 text-xs text-rose-200 flex items-start gap-2">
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
            className="w-full min-h-[48px] px-4 py-3 rounded-2xl bg-[#FEE500] hover:bg-[#F5DC00] text-[#191919] font-extrabold text-sm shadow-md shadow-black/40 flex items-center justify-center gap-2.5 active:scale-[0.99] disabled:opacity-60 touch-manipulation transition"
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
            className="w-full min-h-[48px] px-4 py-3 rounded-2xl bg-white hover:bg-slate-100 text-slate-900 font-extrabold text-sm border border-slate-200 shadow-md shadow-black/40 flex items-center justify-center gap-2.5 active:scale-[0.99] disabled:opacity-60 touch-manipulation transition"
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
            className="text-[11px] font-semibold text-slate-400 hover:text-amber-200 underline underline-offset-4 touch-manipulation transition"
          >
            {isLinkMode
              ? '이미 연동한 계정이 있나요? 기존 기록 불러오기'
              : '현재 게스트 기록을 새로 연동하기'}
          </button>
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
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 pb-[calc(4rem+env(safe-area-inset-bottom))]"
      onClick={() => {
        if (!isSwitching) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="existing-account-modal-title"
    >
      <div
        className="w-full max-w-sm rounded-3xl bg-slate-900 border border-amber-400/50 p-5 shadow-2xl shadow-black/85 space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-2xl bg-amber-400/15 border border-amber-400/45 flex items-center justify-center shrink-0">
            <UserCheck className="w-5 h-5 text-amber-300" />
          </div>
          <div className="min-w-0">
            <h2
              id="existing-account-modal-title"
              className="text-base font-black text-slate-50 leading-snug"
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
          <div className="rounded-xl bg-rose-950/75 border border-rose-500/45 px-3 py-2 text-xs text-rose-200">
            {errorMsg}
          </div>
        )}

        {provider ? (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={isSwitching}
              onClick={onClose}
              className="min-h-[46px] rounded-2xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 font-bold text-sm active:scale-[0.98] disabled:opacity-45 touch-manipulation transition"
            >
              취소
            </button>
            <button
              type="button"
              disabled={isSwitching}
              onClick={() => void handleConfirm(provider)}
              className="min-h-[46px] rounded-2xl bg-gradient-to-r from-amber-500 to-emerald-400 hover:from-amber-400 hover:to-emerald-300 text-slate-950 font-black text-sm shadow-lg shadow-amber-950/50 active:scale-[0.98] disabled:opacity-50 touch-manipulation transition inline-flex items-center justify-center gap-1.5"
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
              className="w-full min-h-[46px] rounded-2xl bg-[#FEE500] text-[#191919] font-extrabold text-sm flex items-center justify-center gap-2 touch-manipulation"
            >
              <KakaoBubbleIcon className="w-4 h-4" />
              <span>카카오 기존 기록 불러오기</span>
            </button>
            <button
              type="button"
              disabled={isSwitching}
              onClick={() => void handleConfirm('google')}
              className="w-full min-h-[46px] rounded-2xl bg-white text-slate-900 font-extrabold text-sm flex items-center justify-center gap-2 touch-manipulation"
            >
              <GoogleGIcon className="w-4 h-4" />
              <span>구글 기존 기록 불러오기</span>
            </button>
            <button
              type="button"
              disabled={isSwitching}
              onClick={onClose}
              className="w-full min-h-[42px] rounded-2xl bg-slate-800 border border-slate-700 text-slate-300 font-bold text-xs touch-manipulation"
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
// 3. Post-Link Pure Nickname Conflict Modal (Warm Celebratory Tone — NO Error Tone!)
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
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 pb-[calc(4rem+env(safe-area-inset-bottom))]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="linked-nickname-conflict-title"
    >
      <div className="w-full max-w-sm rounded-3xl bg-gradient-to-b from-emerald-950/95 via-slate-900 to-slate-950 border border-amber-400/60 p-5 shadow-2xl shadow-amber-950/40 space-y-4">
        {/* Celebratory Header */}
        <div className="flex flex-col items-center text-center space-y-2.5">
          <div className="relative w-14 h-14 rounded-2xl bg-gradient-to-br from-amber-400/25 to-emerald-500/25 border border-amber-400/60 flex items-center justify-center shadow-lg shadow-amber-950/50">
            <PartyPopper className="w-7 h-7 text-amber-300" />
            <Sparkles className="w-4 h-4 text-emerald-300 absolute -top-1.5 -right-1.5 animate-pulse" />
          </div>

          <div className="space-y-1.5">
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-400/50 text-[10.5px] font-extrabold text-emerald-200">
              고정 멤버 승격 완료
            </span>
            <h2
              id="linked-nickname-conflict-title"
              className="text-base font-black text-amber-200 leading-snug"
            >
              🎉 계정 연동 완료!
            </h2>
            <p className="text-xs text-slate-200 leading-relaxed">
              기존 LP와 훈장은 안전하게 저장되었어요. 다만{' '}
              <strong className="text-amber-300 font-extrabold">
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
              placeholder="예: 한강타짜, RiverKing"
              className="w-full rounded-2xl bg-slate-950/90 border border-amber-400/50 px-3.5 py-3 text-base text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-400 focus:ring-2 focus:ring-emerald-400/25 disabled:opacity-50"
            />
          </div>

          {hintMessage && (
            <div className="rounded-xl bg-amber-950/60 border border-amber-400/45 px-3 py-2 text-xs text-amber-200 leading-snug">
              {hintMessage}
            </div>
          )}

          <button
            type="submit"
            disabled={isSubmitting || trimmedLength < NICKNAME_MIN_LENGTH}
            className="w-full min-h-[48px] py-3 rounded-2xl bg-gradient-to-r from-amber-500 via-amber-400 to-emerald-400 hover:from-amber-400 hover:to-emerald-300 text-slate-950 font-black text-sm shadow-lg shadow-amber-950/50 active:scale-[0.99] disabled:opacity-40 disabled:pointer-events-none touch-manipulation transition inline-flex items-center justify-center gap-2"
          >
            {isSubmitting && <Loader2 className="w-4 h-4 animate-spin" />}
            <span>{isSubmitting ? '확인 중...' : '이 고유 닉네임으로 평생 소유하기'}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
