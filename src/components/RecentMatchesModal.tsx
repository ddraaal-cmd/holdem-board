import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Clock,
  Crown,
  Eye,
  Loader2,
  RefreshCw,
  ScrollText,
  Sparkles,
  Ticket,
  Volume2,
  X,
} from 'lucide-react';
import {
  type GodEyeAnalyzeResponse,
  type GodEyeQuota,
  type GodEyeReportStatus,
  QUOTA_EXHAUSTED_TOAST,
  type RecentMatchSummary,
  extractQuotaPatchFromResponse,
  fetchMyGodEyeQuota,
  fetchMyRecentMatches,
  formatRelativeTimeKo,
  invokeAnalyzeGodEye,
  mapGodEyeErrorKo,
  resolveGodEyeEntryState,
} from '../lib/godEyeService';
import { stopGodEyeAudio, unlockGodEyeAudio } from '../utils/godEyeAudio';
import { GodEyeReportModal } from './GodEyeReportModal';

interface RecentMatchesModalProps {
  isOpen: boolean;
  /** True when the user has a valid Supabase Auth session (`authState.userId !== null`). */
  hasAuthSession?: boolean;
  /** True when the user has finished setting a profile nickname. */
  hasProfileNickname?: boolean;
  fallbackTickets?: number;
  serverClockOffsetMs?: number;
  myUserId?: string | null;
  myNickname?: string | null;
  onStoredTicketsSynced?: (storedTickets: number) => void;
  onOpenNicknameSetup?: () => void;
  onClose: () => void;
}

export function RecentMatchesModal({
  isOpen,
  hasAuthSession,
  hasProfileNickname,
  fallbackTickets = 0,
  serverClockOffsetMs = 0,
  myUserId = null,
  myNickname = null,
  onStoredTicketsSynced,
  onOpenNicknameSetup,
  onClose,
}: RecentMatchesModalProps) {
  const hasNicknameReady = hasProfileNickname ?? Boolean(myNickname?.trim());
  const hasSessionReady = hasAuthSession ?? hasNicknameReady;
  const canLoadRecentMatches = hasSessionReady && hasNicknameReady;
  const [matches, setMatches] = useState<RecentMatchSummary[]>([]);
  const [quota, setQuota] = useState<GodEyeQuota | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [openingRoomId, setOpeningRoomId] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const [activeReport, setActiveReport] = useState<{
    roomId: string;
    initialResponse: GodEyeAnalyzeResponse;
  } | null>(null);
  const godEyeAudioRef = useRef<HTMLAudioElement | null>(null);
  const openRequestSeqRef = useRef(0);
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = window.setTimeout(() => setToastMsg(null), 3800);
    return () => window.clearTimeout(t);
  }, [toastMsg]);

  const loadData = useCallback(async () => {
    if (!canLoadRecentMatches) {
      setMatches([]);
      setQuota(null);
      setLoadError(null);
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    setLoadError(null);
    try {
      const [quotaRes, matchesRes] = await Promise.all([
        fetchMyGodEyeQuota(),
        fetchMyRecentMatches(10),
      ]);
      setQuota(quotaRes);
      setMatches(matchesRes);
      if (onStoredTicketsSynced) {
        onStoredTicketsSynced(quotaRes.stored_tickets);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '최근 전적을 불러오지 못했습니다.');
    } finally {
      setIsLoading(false);
    }
  }, [canLoadRecentMatches, onStoredTicketsSynced]);

  useEffect(() => {
    if (!isOpen) {
      openRequestSeqRef.current += 1;
      stopGodEyeAudio(godEyeAudioRef.current, { clearSource: true });
      setActiveReport(null);
      setOpeningRoomId(null);
      return;
    }
    setToastMsg(null);
    void loadData();
  }, [isOpen, loadData]);

  useEffect(() => {
    if (!isOpen || activeReport) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, activeReport, onClose]);

  const applyQuotaPatch = useCallback(
    (patch: Partial<GodEyeQuota>) => {
      setQuota((prev) => ({
        daily_free_limit: patch.daily_free_limit ?? prev?.daily_free_limit ?? 2,
        daily_free_used: patch.daily_free_used ?? prev?.daily_free_used ?? 0,
        daily_free_remaining: patch.daily_free_remaining ?? prev?.daily_free_remaining ?? 0,
        stored_tickets: patch.stored_tickets ?? prev?.stored_tickets ?? fallbackTickets,
        next_reset_at: patch.next_reset_at ?? prev?.next_reset_at ?? '',
      }));
      if (typeof patch.stored_tickets === 'number' && onStoredTicketsSynced) {
        onStoredTicketsSynced(patch.stored_tickets);
      }
    },
    [fallbackTickets, onStoredTicketsSynced],
  );

  const handleReportStatusChanged = useCallback(
    (targetRoomId: string, nextStatus: GodEyeReportStatus) => {
      setMatches((prev) =>
        prev.map((m) =>
          m.room_id === targetRoomId
            ? { ...m, is_unlocked: true, report_status: nextStatus, can_open_god_eye: true }
            : m,
        ),
      );
    },
    [],
  );

  const handleOpenMatchGodEye = async (match: RecentMatchSummary) => {
    if (openingRoomId) return;

    const entryState = resolveGodEyeEntryState({
      isUnlocked: match.is_unlocked,
      canOpen: match.can_open_god_eye,
      validHandCount: match.valid_hand_count,
      quota,
      fallbackTickets,
    });

    if (entryState.disabled) return;
    if (entryState.showExhaustedToastOnClick) {
      showToast(QUOTA_EXHAUSTED_TOAST);
      return;
    }

    stopGodEyeAudio(godEyeAudioRef.current, { clearSource: true });
    godEyeAudioRef.current = unlockGodEyeAudio();

    openRequestSeqRef.current += 1;
    const reqSeq = openRequestSeqRef.current;

    setOpeningRoomId(match.room_id);
    setToastMsg(null);
    try {
      const res = await invokeAnalyzeGodEye(match.room_id, 'open');
      if (reqSeq !== openRequestSeqRef.current || !isOpenRef.current) {
        return;
      }
      const quotaPatch = extractQuotaPatchFromResponse(res);
      if (quotaPatch) {
        applyQuotaPatch(quotaPatch);
      }

      if (!res.ok || !res.facts_json) {
        showToast(mapGodEyeErrorKo(res.error));
        return;
      }

      setMatches((prev) =>
        prev.map((m) =>
          m.room_id === match.room_id
            ? {
                ...m,
                is_unlocked: true,
                report_status: res.status ?? m.report_status ?? 'generating',
                can_open_god_eye: true,
              }
            : m,
        ),
      );
      setActiveReport({
        roomId: match.room_id,
        initialResponse: res,
      });
    } finally {
      if (reqSeq === openRequestSeqRef.current) {
        setOpeningRoomId(null);
      }
    }
  };

  if (!isOpen) return null;

  const nowMs = Date.now() + serverClockOffsetMs;
  const freeLimit = quota?.daily_free_limit ?? 2;
  const freeRemaining = quota?.daily_free_remaining ?? 2;
  const storedTickets = quota?.stored_tickets ?? fallbackTickets;

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#020a0d]/82 backdrop-blur-sm p-0 sm:p-4"
        onClick={onClose}
        role="dialog"
        aria-modal="true"
        aria-labelledby="recent-matches-modal-title"
      >
        <div
          className="w-full sm:max-w-md max-h-[88dvh] flex flex-col rounded-t-2xl sm:rounded-2xl arena-elevated shadow-[0_24px_64px_rgba(0,0,0,0.75)] overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Pinned Header */}
          <div className="shrink-0 px-4 pt-4 pb-3 border-b border-white/10 bg-[#061317]/65 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-400/30 flex items-center justify-center shrink-0">
                <ScrollText className="w-4 h-4 text-emerald-300" />
              </span>
              <div className="min-w-0">
                <h2
                  id="recent-matches-modal-title"
                  className="text-sm sm:text-base font-extrabold text-slate-50 truncate"
                >
                  최근 전적 (최대 10판)
                </h2>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={isLoading || !canLoadRecentMatches}
                onClick={() => void loadData()}
                aria-label="새로고침"
                className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-emerald-200 flex items-center justify-center active:scale-95 disabled:opacity-40 touch-manipulation transition"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              </button>
              <button
                type="button"
                onClick={onClose}
                aria-label="닫기"
                className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white flex items-center justify-center active:scale-95 touch-manipulation transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Pinned Top Quota Summary HUD Bar */}
          <div className="shrink-0 px-4 py-2.5 bg-[#061317]/45 border-b border-white/[0.08] flex items-center justify-between gap-2 text-[11px]">
            <div className="flex items-center gap-1.5 min-w-0">
              <Sparkles className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span className="font-bold text-slate-200 truncate">
                오늘 무료 분석:{' '}
                <strong className="font-mono text-emerald-300">
                  {freeRemaining} / {freeLimit}
                </strong>{' '}
                <span className="text-[10px] font-medium text-slate-400">(매일 00:00 초기화)</span>
              </span>
            </div>

            <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#D4B982]/14 border border-[#D4B982]/35 text-[#D4B982] font-bold shrink-0">
              <Ticket className="w-3 h-3 shrink-0" />
              <span>티켓 {storedTickets}장</span>
            </div>
          </div>

          {/* Inline Notification Toast */}
          {toastMsg && (
            <div className="shrink-0 mx-4 mt-2.5 rounded-xl bg-[#D4B982]/14 border border-[#D4B982]/35 px-3 py-2 flex items-start gap-2 text-[11px] font-bold text-[#f3e6c8]">
              <AlertCircle className="w-4 h-4 text-[#D4B982] shrink-0 mt-0.5" />
              <span className="leading-snug">{toastMsg}</span>
            </div>
          )}

          {/* Scrollable Matches List (Safe-Zone bottom clearance preserved) */}
          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 pt-3 pb-[var(--safe-bottom-netlify)] sm:pb-6 space-y-2">
            {!canLoadRecentMatches ? (
              <div className="rounded-xl arena-inset px-5 py-10 text-center space-y-3">
                <div className="w-11 h-11 rounded-xl bg-emerald-500/12 border border-emerald-400/30 flex items-center justify-center mx-auto">
                  <ScrollText className="w-5 h-5 text-emerald-300" />
                </div>
                <p className="text-sm font-extrabold text-slate-100 leading-snug break-keep">
                  닉네임을 설정하고 한 판 플레이하면 최근 전적이 기록됩니다.
                </p>
                <p className="text-[11.5px] text-slate-400 leading-relaxed break-keep">
                  랭크전이나 친선전을 3핸드 이상 플레이하고 종료하면
                  <br />
                  이곳에서 최근 10판의 명장면을 AI 신의 시선으로 복기할 수 있어요.
                </p>
                {onOpenNicknameSetup && (
                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenNicknameSetup();
                      }}
                      className="inline-flex items-center justify-center px-4 py-2 rounded-xl arena-cta-emerald font-black text-xs touch-manipulation transition"
                    >
                      닉네임 설정하기
                    </button>
                  </div>
                )}
              </div>
            ) : isLoading && matches.length === 0 ? (
              <div className="space-y-2 py-2">
                {[0, 1, 2, 3].map((i) => (
                  <div
                    key={i}
                    className="h-[74px] rounded-xl bg-[#061317]/70 border border-white/[0.07] animate-pulse"
                  />
                ))}
              </div>
            ) : loadError ? (
              <div className="rounded-xl bg-rose-950/55 border border-rose-500/35 p-4 text-center space-y-2.5">
                <p className="text-xs font-semibold text-rose-200">{loadError}</p>
                <button
                  type="button"
                  onClick={() => void loadData()}
                  className="px-3.5 py-1.5 rounded-lg bg-white/[0.08] hover:bg-white/[0.14] border border-white/15 text-xs font-bold text-slate-100"
                >
                  다시 시도
                </button>
              </div>
            ) : matches.length === 0 ? (
              <div className="rounded-xl arena-inset px-4 py-10 text-center space-y-2">
                <div className="w-11 h-11 rounded-xl bg-white/[0.04] border border-white/10 flex items-center justify-center mx-auto">
                  <Eye className="w-5 h-5 text-slate-500" />
                </div>
                <p className="text-sm font-extrabold text-slate-200">
                  아직 종료된 온라인 경기 기록이 없어요
                </p>
                <p className="text-[11.5px] text-slate-400 leading-relaxed">
                  랭크전이나 친선전을 3핸드 이상 플레이하고 종료하면
                  <br />
                  이곳에서 최근 10판의 명장면을 다시 복기할 수 있어요.
                </p>
              </div>
            ) : (
              matches.map((m) => {
                const entry = resolveGodEyeEntryState({
                  isUnlocked: m.is_unlocked,
                  canOpen: m.can_open_god_eye,
                  validHandCount: m.valid_hand_count,
                  quota,
                  fallbackTickets,
                });
                const isOpeningThis = openingRoomId === m.room_id;
                const isFirst = m.my_final_rank === 1;
                const finishedMs = Date.parse(m.finished_at);
                const isExpiredRawLog =
                  !m.is_unlocked &&
                  !m.can_open_god_eye &&
                  m.valid_hand_count === 0 &&
                  Number.isFinite(finishedMs) &&
                  nowMs - finishedMs >= 14 * 24 * 60 * 60 * 1000;

                return (
                  <div
                    key={m.room_id}
                    className={`rounded-xl border p-3 flex items-center justify-between gap-2.5 transition ${
                      m.is_unlocked
                        ? 'bg-emerald-500/[0.08] border-emerald-400/30'
                        : 'bg-[#061317]/65 border-white/[0.08]'
                    }`}
                  >
                    {/* Left Info: Mode, Rank, LP Delta, Hands, Relative Time */}
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span
                          className={`text-[9.5px] font-bold px-1.5 py-0.5 rounded-md border shrink-0 ${
                            m.match_type === 'ranked'
                              ? 'bg-[#D4B982]/14 border-[#D4B982]/35 text-[#D4B982]'
                              : 'bg-white/[0.05] border-white/10 text-slate-300'
                          }`}
                        >
                          {m.match_type === 'ranked' ? '랭크전' : '친선전'}
                        </span>

                        <span
                          className={`inline-flex items-center gap-0.5 text-xs font-extrabold ${
                            isFirst ? 'text-[#D4B982]' : 'text-slate-100'
                          }`}
                        >
                          {isFirst && <Crown className="w-3.5 h-3.5 text-[#D4B982] shrink-0" />}
                          <span>
                            {m.my_final_rank ? `${m.my_final_rank}위` : '-'}
                            {m.total_players > 0 ? ` / ${m.total_players}인` : ''}
                          </span>
                        </span>

                        {m.match_type === 'ranked' && m.my_lp_delta !== null && (
                          <span
                            className={`text-[10.5px] font-mono font-bold px-1.5 py-0.5 rounded-md border ${
                              m.my_lp_delta > 0
                                ? 'bg-emerald-500/14 border-emerald-400/35 text-emerald-300'
                                : m.my_lp_delta < 0
                                  ? 'bg-rose-500/12 border-rose-400/30 text-rose-300'
                                  : 'bg-white/[0.05] border-white/10 text-slate-300'
                            }`}
                          >
                            {m.my_lp_delta > 0 ? `+${m.my_lp_delta} LP` : `${m.my_lp_delta} LP`}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2 text-[10.5px] text-slate-400">
                        <span>
                          {m.valid_hand_count > 0
                            ? `${m.valid_hand_count}핸드`
                            : m.is_unlocked
                              ? '리포트 보관됨'
                              : isExpiredRawLog
                                ? '14일 경과 만료'
                                : '3핸드 미만'}
                        </span>
                        <span className="text-slate-600">·</span>
                        <span className="inline-flex items-center gap-0.5">
                          <Clock className="w-3 h-3 text-slate-500" />
                          <span>{formatRelativeTimeKo(m.finished_at, nowMs)}</span>
                        </span>
                      </div>
                    </div>

                    {/* Right CTA Button */}
                    <button
                      type="button"
                      disabled={entry.disabled || Boolean(openingRoomId)}
                      onClick={() => void handleOpenMatchGodEye(m)}
                      className={`shrink-0 min-h-[42px] px-3 py-1.5 rounded-xl border text-center transition active:scale-[0.98] touch-manipulation flex flex-col items-center justify-center leading-tight ${
                        entry.statusKind === 'unlocked'
                          ? 'bg-emerald-500/16 hover:bg-emerald-500/24 border-emerald-400/45 text-emerald-100'
                          : entry.statusKind === 'insufficient_hands'
                            ? 'bg-white/[0.03] border-white/[0.07] text-slate-500 cursor-not-allowed'
                            : entry.statusKind === 'exhausted'
                              ? 'bg-white/[0.04] border-white/10 text-slate-400 hover:border-[#D4B982]/40'
                              : 'arena-cta-emerald'
                      }`}
                    >
                      {isOpeningThis ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-extrabold">
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>여는 중...</span>
                        </span>
                      ) : entry.statusKind === 'unlocked' ? (
                        <span className="inline-flex items-center gap-1 text-[11px] font-extrabold text-emerald-200">
                          <Volume2 className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
                          <span>다시 보기 (무료)</span>
                        </span>
                      ) : entry.statusKind === 'insufficient_hands' ? (
                        <span className="text-[11px] font-bold">
                          {isExpiredRawLog ? '기보 만료' : '핸드 부족'}
                        </span>
                      ) : (
                        <>
                          <span className="inline-flex items-center gap-1 text-[11px] font-black">
                            <Volume2 className="w-3.5 h-3.5 shrink-0" />
                            <span>신의 시선 열기</span>
                          </span>
                          <span
                            className={`text-[9.5px] font-bold mt-0.5 ${
                              entry.statusKind === 'daily_free'
                                ? 'text-[#041510]/80'
                                : entry.statusKind === 'ticket'
                                  ? 'text-[#041510]/85'
                                  : 'text-slate-400'
                            }`}
                          >
                            {entry.statusKind === 'daily_free'
                              ? `무료 ${freeRemaining}/${freeLimit} 우선`
                              : entry.statusKind === 'ticket'
                                ? `티켓 1장 (보유 ${storedTickets})`
                                : '오늘 무료 소진'}
                          </span>
                        </>
                      )}
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Nested God Eye Report Overlay */}
      <GodEyeReportModal
        key={activeReport?.roomId ?? 'closed'}
        isOpen={Boolean(activeReport)}
        roomId={activeReport?.roomId ?? null}
        initialResponse={activeReport?.initialResponse ?? null}
        audioElement={godEyeAudioRef.current}
        myUserId={myUserId}
        myNickname={myNickname}
        onClose={() => setActiveReport(null)}
        onQuotaUpdated={applyQuotaPatch}
        onReportStatusChanged={handleReportStatusChanged}
      />
    </>
  );
}
