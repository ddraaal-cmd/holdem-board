import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent } from 'react';
import {
  AlertTriangle,
  Coins,
  LogIn,
  PlusCircle,
  Timer,
  Users,
  X,
} from 'lucide-react';
import {
  type FriendlyRoomInvitePreview,
  fetchFriendlyRoomInvitePreview,
} from '../lib/roomService';
import {
  DEFAULT_FRIENDLY_TURN_TIMER_SECONDS,
  FRIENDLY_TURN_TIMER_OPTION_META,
  type FriendlyTurnTimerSeconds,
  formatTurnTimerLabel,
} from '../lib/turnTimer';

export type RoomSheetMode = 'friendly' | 'offline';
export type RoomSheetTab = 'create' | 'join';

interface FriendlyRoomModalProps {
  isOpen: boolean;
  mode: RoomSheetMode;
  initialTab: RoomSheetTab;
  initialCode?: string;
  isSupabaseConfigured: boolean;
  isBusy: boolean;
  error: string | null;
  onCreateFriendly: (turnTimerSeconds: FriendlyTurnTimerSeconds) => void;
  onJoinFriendly: (code: string) => void;
  onCreateOffline: () => void;
  onJoinOffline: (code: string) => void;
  onClearError: () => void;
  onClose: () => void;
}

const sanitizeRoomCode = (raw: string) =>
  raw.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 6);

export function FriendlyRoomModal({
  isOpen,
  mode,
  initialTab,
  initialCode = '',
  isSupabaseConfigured,
  isBusy,
  error,
  onCreateFriendly,
  onJoinFriendly,
  onCreateOffline,
  onJoinOffline,
  onClearError,
  onClose,
}: FriendlyRoomModalProps) {
  const [activeTab, setActiveTab] = useState<RoomSheetTab>(initialTab);
  const [friendlyTurnTimer, setFriendlyTurnTimer] = useState<FriendlyTurnTimerSeconds>(
    DEFAULT_FRIENDLY_TURN_TIMER_SECONDS,
  );
  const [codeInput, setCodeInput] = useState<string>(() => sanitizeRoomCode(initialCode));
  const [invitePreview, setInvitePreview] = useState<FriendlyRoomInvitePreview | null>(null);
  const isComposingRef = useRef(false);

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab(initialTab);
    if (initialCode) {
      setCodeInput(sanitizeRoomCode(initialCode));
    }
    setInvitePreview(null);
  }, [isOpen, mode, initialTab, initialCode]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isBusy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isBusy, onClose]);

  const normalizedCode = sanitizeRoomCode(codeInput);

  // Inspect entered 6-char Friendly room code only to warn on actual join blockers
  useEffect(() => {
    if (
      !isOpen ||
      !isSupabaseConfigured ||
      mode !== 'friendly' ||
      activeTab !== 'join' ||
      normalizedCode.length !== 6
    ) {
      setInvitePreview(null);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      void fetchFriendlyRoomInvitePreview(normalizedCode)
        .then((preview) => {
          if (!cancelled) setInvitePreview(preview);
        })
        .catch(() => {
          if (!cancelled) setInvitePreview(null);
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isOpen, isSupabaseConfigured, mode, activeTab, normalizedCode]);

  if (!isOpen) return null;

  const isFriendly = mode === 'friendly';
  const blockerMessage = invitePreview
    ? invitePreview.status === 'playing'
      ? '이미 게임이 시작된 방입니다.'
      : invitePreview.status === 'finished'
        ? '이미 종료된 방입니다.'
        : invitePreview.player_count >= invitePreview.max_players
          ? `정원(${invitePreview.max_players}명)이 가득 찬 방입니다.`
          : null
    : null;

  const handleJoinSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (normalizedCode.length !== 6) return;
    if (isFriendly) {
      onJoinFriendly(normalizedCode);
    } else {
      onJoinOffline(normalizedCode);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text');
    if (!pasted) return;
    e.preventDefault();
    isComposingRef.current = false;
    setCodeInput(sanitizeRoomCode(pasted));
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#020a0d]/80 backdrop-blur-sm sm:p-4"
      onClick={() => {
        if (!isBusy) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="room-sheet-modal-title"
    >
      <div
        className="w-full max-w-md rounded-t-2xl sm:rounded-2xl arena-elevated shadow-[0_24px_64px_rgba(0,0,0,0.72)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 py-3.5 border-b border-white/10 bg-[#061317]/65 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-400/30 flex items-center justify-center shrink-0">
              {isFriendly ? (
                <Users className="w-4 h-4 text-emerald-300" />
              ) : (
                <Coins className="w-4 h-4 text-emerald-300" />
              )}
            </span>
            <div className="min-w-0">
              <h2
                id="room-sheet-modal-title"
                className="text-sm sm:text-base font-extrabold text-slate-100 leading-tight truncate"
              >
                {isFriendly ? '친선전' : '오프라인 칩 보드'}
              </h2>
              <p className="text-[11px] text-slate-400 truncate">
                {isFriendly
                  ? '2~6인 · 코드 초대 · AI 봇 연습 지원'
                  : '실물 카드용 · 2~8인 · 타이머 없음'}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            aria-label="닫기"
            className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white flex items-center justify-center disabled:opacity-40 active:scale-95 touch-manipulation transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="px-4 pt-3.5 pb-[var(--safe-bottom-netlify)] sm:pb-4 space-y-3.5">
          {/* Segmented Create / Join Switch */}
          <div className="grid grid-cols-2 gap-1 p-1 rounded-xl arena-inset">
            <button
              type="button"
              onClick={() => {
                setActiveTab('create');
                onClearError();
              }}
              className={`min-h-[38px] rounded-lg text-xs font-extrabold flex items-center justify-center gap-1.5 touch-manipulation transition ${
                activeTab === 'create'
                  ? 'bg-emerald-500/20 text-emerald-200 border border-emerald-400/35'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <PlusCircle className="w-3.5 h-3.5" />
              <span>방 만들기</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab('join');
                onClearError();
              }}
              className={`min-h-[38px] rounded-lg text-xs font-extrabold flex items-center justify-center gap-1.5 touch-manipulation transition ${
                activeTab === 'join'
                  ? 'bg-emerald-500/20 text-emerald-200 border border-emerald-400/35'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <LogIn className="w-3.5 h-3.5" />
              <span>방 코드 입장</span>
            </button>
          </div>

          {error && (
            <div className="rounded-xl bg-rose-950/60 border border-rose-500/35 px-3 py-2 text-xs text-rose-200 leading-snug">
              {error}
            </div>
          )}

          {activeTab === 'create' ? (
            isFriendly ? (
              <div className="space-y-3">
                {/* Preserved Friendly Turn Timer Options (25s / 45s Default / 60s) */}
                <div className="rounded-xl arena-inset p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-200">
                      <Timer className="w-3.5 h-3.5 text-[#D4B982] shrink-0" />
                      <span>턴 제한 시간</span>
                    </span>
                    <span className="text-[10.5px] text-slate-400">대기실에서도 변경 가능</span>
                  </div>

                  <div
                    className="grid grid-cols-3 gap-1.5"
                    role="radiogroup"
                    aria-label="친선전 턴 제한 시간"
                  >
                    {FRIENDLY_TURN_TIMER_OPTION_META.map((opt) => {
                      const isSelected = friendlyTurnTimer === opt.seconds;
                      return (
                        <button
                          key={opt.seconds}
                          type="button"
                          role="radio"
                          aria-checked={isSelected}
                          disabled={isBusy}
                          onClick={() => setFriendlyTurnTimer(opt.seconds)}
                          className={`min-h-[40px] px-1.5 py-1.5 rounded-lg border text-[11px] sm:text-xs font-extrabold whitespace-nowrap active:scale-[0.98] disabled:opacity-50 touch-manipulation transition ${
                            isSelected
                              ? 'bg-emerald-500/18 border-emerald-400/55 text-emerald-100'
                              : 'bg-white/[0.03] border-white/10 text-slate-300 hover:border-white/20'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="text-[11px] text-slate-400 px-0.5">
                  • 1,000칩 시작 · 매 8핸드 블라인드 상승 · LP 변동 없음
                </div>

                <button
                  type="button"
                  disabled={isBusy || !isSupabaseConfigured}
                  onClick={() => onCreateFriendly(friendlyTurnTimer)}
                  className="w-full min-h-[46px] py-2.5 px-4 rounded-xl arena-cta-emerald font-black text-sm disabled:opacity-45 touch-manipulation transition"
                >
                  {isBusy
                    ? '방 생성 중...'
                    : `친선전 방 만들기 (${formatTurnTimerLabel(friendlyTurnTimer)})`}
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="rounded-xl arena-inset p-3 text-xs text-slate-300 space-y-1">
                  <div className="font-bold text-slate-100">실물 카드 전용 공용 칩 보드</div>
                  <p className="text-[11px] text-slate-400 leading-relaxed">
                    2~8인 · 1,000칩 시작 · 매 8핸드 블라인드 상승 · 턴 타이머 없이 자유 진행
                  </p>
                </div>

                <button
                  type="button"
                  disabled={isBusy || !isSupabaseConfigured}
                  onClick={onCreateOffline}
                  className="w-full min-h-[46px] py-2.5 px-4 rounded-xl arena-cta-emerald font-black text-sm disabled:opacity-45 touch-manipulation transition"
                >
                  {isBusy ? '보드 생성 중...' : '오프라인 칩 보드 만들기'}
                </button>
              </div>
            )
          ) : (
            <div className="space-y-2.5">
              {blockerMessage && (
                <div className="rounded-xl bg-rose-950/60 border border-rose-500/40 px-3 py-2 text-[11px] font-semibold text-rose-200 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                  <span>{blockerMessage}</span>
                </div>
              )}

              <form onSubmit={handleJoinSubmit} className="space-y-2.5">
                <input
                  type="text"
                  inputMode="text"
                  autoCapitalize="characters"
                  autoCorrect="off"
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                  value={codeInput}
                  onCompositionStart={() => {
                    isComposingRef.current = true;
                  }}
                  onCompositionEnd={(e) => {
                    isComposingRef.current = false;
                    setCodeInput(sanitizeRoomCode(e.currentTarget.value));
                  }}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (isComposingRef.current) {
                      setCodeInput(val);
                    } else {
                      setCodeInput(sanitizeRoomCode(val));
                    }
                  }}
                  onPaste={handlePaste}
                  maxLength={6}
                  placeholder="방 코드 6자리 입력"
                  aria-label={isFriendly ? '친선전 코드 6자리' : '오프라인 보드 코드 6자리'}
                  className="w-full rounded-xl arena-inset px-3.5 py-3 text-center text-lg font-mono font-extrabold uppercase tracking-[0.26em] text-[#D4B982] placeholder:text-slate-500 placeholder:normal-case placeholder:tracking-normal placeholder:font-sans placeholder:text-xs focus:outline-none focus:border-emerald-400/60 focus:ring-2 focus:ring-emerald-400/20"
                />

                <button
                  type="submit"
                  disabled={isBusy || !isSupabaseConfigured || normalizedCode.length !== 6}
                  className="w-full min-h-[46px] py-2.5 px-4 rounded-xl arena-cta-emerald font-black text-sm disabled:opacity-40 disabled:pointer-events-none touch-manipulation transition"
                >
                  {isBusy ? '입장 중...' : '방 코드로 입장하기'}
                </button>
              </form>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
