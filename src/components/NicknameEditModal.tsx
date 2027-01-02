import { useEffect, useState, type FormEvent } from 'react';
import { AlertCircle, CheckCircle2, Clock, Link2, ShieldAlert, UserPen, X } from 'lucide-react';
import type { PlayerProfile, UpdateNicknameResult } from '../types/game';
import {
  getNicknameCooldownInfo,
  mapNicknameErrorMessage,
  NICKNAME_MAX_LENGTH,
  NICKNAME_MIN_LENGTH,
  validateNicknameClient,
} from '../lib/nicknamePolicy';
import { loadLastNickname } from '../lib/storage';
import { stripGuestTag } from '../utils/authHelper';

interface NicknameEditModalProps {
  isOpen: boolean;
  myProfile: PlayerProfile | null;
  isGuest?: boolean;
  serverClockOffsetMs: number;
  hasActiveGame: boolean;
  contextHint?: string | null;
  onClose: () => void;
  onSubmitNickname: (nickname: string) => Promise<UpdateNicknameResult>;
  onSuccess?: (nickname: string) => void;
  onOpenExistingAccountLogin?: () => void;
  onOpenAccountLink?: () => void;
}

export function NicknameEditModal({
  isOpen,
  myProfile,
  isGuest = true,
  serverClockOffsetMs,
  hasActiveGame,
  contextHint,
  onClose,
  onSubmitNickname,
  onSuccess,
  onOpenExistingAccountLogin,
  onOpenAccountLink,
}: NicknameEditModalProps) {
  const [inputValue, setInputValue] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [serverCooldownNextAt, setServerCooldownNextAt] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!isOpen) return;
    const rawInitial = myProfile?.nickname ?? loadLastNickname().trim();
    const initial = stripGuestTag(rawInitial).slice(0, NICKNAME_MAX_LENGTH);
    setInputValue(initial);
    setErrorMsg(null);
    setServerCooldownNextAt(null);
    setNowMs(Date.now());
  }, [isOpen, myProfile?.nickname]);

  useEffect(() => {
    if (!isOpen) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isSubmitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isSubmitting, onClose]);

  if (!isOpen) return null;

  const estimatedServerNowMs = nowMs + serverClockOffsetMs;
  const cooldown = getNicknameCooldownInfo(
    myProfile?.nickname_updated_at ?? null,
    estimatedServerNowMs,
    serverCooldownNextAt,
  );
  const isFirstSetup = !myProfile || myProfile.nickname_updated_at === null;
  const isLockedByCooldown = cooldown.isActive;
  const isLockedByActiveGame = hasActiveGame;
  const isFormDisabled = isSubmitting || isLockedByCooldown || isLockedByActiveGame;

  const trimmedLength = inputValue.trim().length;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isFormDisabled) return;

    const validation = validateNicknameClient(inputValue);
    if (!validation.valid) {
      setErrorMsg(validation.errorMessage);
      return;
    }

    setErrorMsg(null);
    setIsSubmitting(true);
    try {
      const res = await onSubmitNickname(validation.cleaned);
      if (res.ok) {
        const finalNick = res.nickname ?? validation.cleaned;
        onClose();
        onSuccess?.(finalNick);
        return;
      }

      if (res.error === 'COOLDOWN_ACTIVE' && res.next_available_at) {
        setServerCooldownNextAt(res.next_available_at);
      }

      const refNowMs = res.server_now ? new Date(res.server_now).getTime() : estimatedServerNowMs;
      setErrorMsg(mapNicknameErrorMessage(res.error, res.next_available_at, refNowMs));
    } catch {
      setErrorMsg('닉네임 변경 중 오류가 발생했습니다. 다시 시도해 주세요.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#020a0d]/82 backdrop-blur-sm p-4 pb-[var(--safe-bottom-netlify)]"
      onClick={() => {
        if (!isSubmitting) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="nickname-edit-modal-title"
    >
      <div
        className="w-full max-w-sm rounded-2xl arena-elevated shadow-[0_24px_64px_rgba(0,0,0,0.75)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 py-3.5 border-b border-white/10 bg-[#061317]/65 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-400/30 flex items-center justify-center shrink-0">
              <UserPen className="w-4 h-4 text-emerald-300" />
            </div>
            <div className="min-w-0">
              <h2
                id="nickname-edit-modal-title"
                className="text-sm sm:text-base font-extrabold text-slate-100 leading-tight"
              >
                {myProfile ? '닉네임 변경' : '닉네임 설정'}
              </h2>
              {myProfile && (
                <p className="text-[11px] text-slate-400 mt-0.5 truncate">
                  현재 닉네임:{' '}
                  <strong className="text-slate-200 font-bold">{myProfile.nickname}</strong>
                </p>
              )}
            </div>
          </div>

          <button
            type="button"
            disabled={isSubmitting}
            onClick={onClose}
            aria-label="닫기"
            className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white flex items-center justify-center disabled:opacity-40 touch-manipulation transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3.5">
          {/* Optional Onboarding Context Hint */}
          {contextHint && (
            <div className="rounded-xl bg-emerald-500/12 border border-emerald-400/30 px-3 py-2.5 text-xs text-emerald-100 leading-relaxed">
              {contextHint}
            </div>
          )}

          {/* Active Game Lock Banner */}
          {isLockedByActiveGame && (
            <div className="rounded-xl bg-rose-950/60 border border-rose-500/40 p-3 flex items-start gap-2 text-xs text-rose-200 leading-relaxed">
              <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>
                진행 중인 게임이나 랭크 매칭 대기 중에는 닉네임을 변경할 수 없습니다. 게임이 끝난 뒤
                변경해 주세요.
              </span>
            </div>
          )}

          {/* 7-Day Cooldown Lock Banner */}
          {!isLockedByActiveGame && isLockedByCooldown && (
            <div className="rounded-xl bg-[#D4B982]/12 border border-[#D4B982]/35 p-3 space-y-1">
              <div className="flex items-center gap-1.5 text-xs font-extrabold text-[#D4B982]">
                <Clock className="w-4 h-4 shrink-0" />
                <span>다음 변경 가능: {cooldown.remainingLabel}</span>
              </div>
              <div className="text-[11px] text-slate-300 pl-5.5">
                {cooldown.nextDateLabel} 이후에 다시 변경할 수 있습니다. (7일 쿨타임)
              </div>
            </div>
          )}

          {/* First-time Setup Notice */}
          {!isLockedByActiveGame && !isLockedByCooldown && isFirstSetup && !(isGuest && !myProfile) && (
            <div className="rounded-xl arena-inset px-3 py-2 flex items-center gap-2 text-[11px] text-emerald-200">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span>최초 1회 즉시 설정 가능 · 저장 후 7일간 변경이 제한됩니다.</span>
            </div>
          )}

          {/* Form */}
          <form onSubmit={handleSubmit} className="space-y-3">
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label
                  htmlFor="nickname-edit-input"
                  className="text-xs font-semibold text-slate-300"
                >
                  {myProfile ? '새 닉네임' : '사용할 닉네임'} ({NICKNAME_MIN_LENGTH}~
                  {NICKNAME_MAX_LENGTH}자)
                </label>
                <span
                  className={`text-[11px] font-mono ${
                    trimmedLength > NICKNAME_MAX_LENGTH
                      ? 'text-rose-400 font-bold'
                      : 'text-slate-400'
                  }`}
                >
                  {trimmedLength} / {NICKNAME_MAX_LENGTH}
                </span>
              </div>
              <input
                id="nickname-edit-input"
                type="text"
                value={inputValue}
                onChange={(e) => {
                  setInputValue(e.target.value.replace(/#/g, ''));
                  if (errorMsg) setErrorMsg(null);
                }}
                maxLength={NICKNAME_MAX_LENGTH}
                disabled={isFormDisabled}
                autoComplete="off"
                placeholder={
                  isGuest ? '예: 아레나고수 (뒤에 #태그 자동 부여)' : '테이블에서 사용할 이름 (2~12자)'
                }
                className="w-full rounded-xl arena-inset px-3.5 py-2.5 text-base text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-emerald-400/60 focus:ring-2 focus:ring-emerald-400/20 disabled:opacity-45 disabled:cursor-not-allowed"
              />
              {isGuest ? (
                <p className="mt-1.5 text-[11px] text-slate-400 leading-snug">
                  게스트는 #태그가 자동 부여됩니다. (소셜 연동 시 제거)
                </p>
              ) : (
                <p className="mt-1.5 text-[11px] text-slate-400 leading-snug">
                  중복 닉네임 불가(대소문자·공백 무시) · # 문자 불가 · 변경 후 7일 쿨타임 적용
                </p>
              )}
            </div>

            {errorMsg && (
              <div className="rounded-xl bg-rose-950/70 border border-rose-500/35 px-3 py-2 text-xs text-rose-200 flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <span className="leading-snug">{errorMsg}</span>
              </div>
            )}

            <div className="grid grid-cols-2 gap-2 pt-1">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={onClose}
                className="min-h-[44px] rounded-xl bg-white/[0.06] hover:bg-white/[0.11] border border-white/10 text-slate-200 font-bold text-sm active:scale-[0.98] disabled:opacity-45 touch-manipulation transition"
              >
                닫기
              </button>
              <button
                type="submit"
                disabled={isFormDisabled || trimmedLength < NICKNAME_MIN_LENGTH}
                className="min-h-[44px] rounded-xl arena-cta-emerald font-black text-sm disabled:opacity-40 disabled:pointer-events-none touch-manipulation transition"
              >
                {isSubmitting
                  ? '저장 중...'
                  : myProfile
                    ? '닉네임 저장'
                    : isGuest
                      ? '게스트로 시작'
                      : '설정 완료'}
              </button>
            </div>
          </form>

          {/* Bottom Shortcut: Existing Account Recovery OR Social Link */}
          {isGuest && !myProfile && onOpenExistingAccountLogin && (
            <div className="pt-2 border-t border-white/10 text-center">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => {
                  onClose();
                  onOpenExistingAccountLogin();
                }}
                className="text-[11px] font-semibold text-[#D4B982] hover:text-emerald-200 underline underline-offset-4 touch-manipulation transition"
              >
                이미 연동한 계정이 있나요? 기존 기록 불러오기
              </button>
            </div>
          )}

          {isGuest && myProfile && onOpenAccountLink && (
            <div className="pt-2 border-t border-white/10 text-center">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => {
                  onClose();
                  onOpenAccountLink();
                }}
                className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-300 hover:text-emerald-200 touch-manipulation transition"
              >
                <Link2 className="w-3.5 h-3.5" />
                <span>카카오·구글 연동하고 #태그 없애기</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
