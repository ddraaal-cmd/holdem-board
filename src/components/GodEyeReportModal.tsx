import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Crown,
  Eye,
  Lock,
  RefreshCw,
  Snowflake,
  Sparkles,
  Unlock,
  X,
} from 'lucide-react';
import {
  type GodEyeAnalyzeResponse,
  type GodEyeQuota,
  type GodEyeReportStatus,
  extractQuotaPatchFromResponse,
  formatKeyActionLabelKo,
  formatStreetBadgeKo,
  getGodEyeCategoryMeta,
  invokeAnalyzeGodEye,
  mapGodEyeErrorKo,
} from '../lib/godEyeService';
import { loadDeckColorMode } from '../lib/uiPrefs';
import { playBadgeUnlock } from '../utils/soundEngine';
import { CardPeelReveal } from './CardPeelReveal';
import { PlayingCard } from './PlayingCard';

interface GodEyeReportModalProps {
  isOpen: boolean;
  roomId: string | null;
  initialResponse: GodEyeAnalyzeResponse | null;
  onClose: () => void;
  onQuotaUpdated?: (patch: Partial<GodEyeQuota>) => void;
  onReportStatusChanged?: (roomId: string, status: GodEyeReportStatus) => void;
}

const POLL_INTERVAL_MS = 2500;
const MAX_AUTO_POLLS = 20;

export function GodEyeReportModal({
  isOpen,
  roomId,
  initialResponse,
  onClose,
  onQuotaUpdated,
  onReportStatusChanged,
}: GodEyeReportModalProps) {
  const [report, setReport] = useState<GodEyeAnalyzeResponse | null>(initialResponse);
  const [activeIdx, setActiveIdx] = useState(0);
  const [revealedKeys, setRevealedKeys] = useState<Set<string>>(() => new Set());
  const [isRetrying, setIsRetrying] = useState(false);
  const [isManualPolling, setIsManualPolling] = useState(false);
  const [pollLimitReached, setPollLimitReached] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const pollCountRef = useRef(0);
  const deckColorMode = useMemo(() => loadDeckColorMode(), [isOpen]);

  // Reset modal view state whenever opened for a new room / initial payload
  useEffect(() => {
    if (!isOpen) return;
    setReport(initialResponse);
    setActiveIdx(0);
    setRevealedKeys(new Set());
    setIsRetrying(false);
    setIsManualPolling(false);
    setPollLimitReached(false);
    setActionError(null);
    pollCountRef.current = 0;

    if (initialResponse) {
      const quotaPatch = extractQuotaPatchFromResponse(initialResponse);
      if (quotaPatch && onQuotaUpdated) {
        onQuotaUpdated(quotaPatch);
      }
      if (roomId && initialResponse.status && onReportStatusChanged) {
        onReportStatusChanged(roomId, initialResponse.status);
      }
    }
  }, [isOpen, roomId, initialResponse]);

  // Close cleanly on ESC key
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const runPollOnce = useCallback(
    async (targetRoomId: string): Promise<GodEyeReportStatus | null> => {
      const res = await invokeAnalyzeGodEye(targetRoomId, 'poll');
      if (res.ok && res.status) {
        setReport((prev) => ({
          ...prev,
          ...res,
          access: prev?.access,
        }));
        if (onReportStatusChanged) {
          onReportStatusChanged(targetRoomId, res.status);
        }
        return res.status;
      }
      if (res.error) {
        setActionError(mapGodEyeErrorKo(res.error));
      }
      return null;
    },
    [onReportStatusChanged],
  );

  // Automatic 2.5s polling while `status === 'generating'` (max 20 polls / ~50s safety guard)
  useEffect(() => {
    if (!isOpen || !roomId || report?.status !== 'generating') return;
    if (pollLimitReached) return;

    let cancelled = false;
    const timer = window.setInterval(() => {
      if (cancelled) return;
      pollCountRef.current += 1;
      if (pollCountRef.current > MAX_AUTO_POLLS) {
        window.clearInterval(timer);
        setPollLimitReached(true);
        return;
      }

      void runPollOnce(roomId).then((nextStatus) => {
        if (cancelled) return;
        if (nextStatus === 'ready' || nextStatus === 'fallback') {
          window.clearInterval(timer);
          setPollLimitReached(false);
        }
      });
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isOpen, roomId, report?.status, pollLimitReached, runPollOnce]);

  const handleManualRefreshPoll = async () => {
    if (!roomId || isManualPolling) return;
    setActionError(null);
    setIsManualPolling(true);
    try {
      pollCountRef.current = 0;
      const nextStatus = await runPollOnce(roomId);
      if (nextStatus === 'generating') {
        setPollLimitReached(false);
      }
    } finally {
      setIsManualPolling(false);
    }
  };

  // 100% Free Retry after HTTP 429 / API fallback (`mode: 'retry'`, ZERO ticket deduction!)
  const handleFreeRetry = async () => {
    if (!roomId || isRetrying) return;
    setActionError(null);
    setIsRetrying(true);
    try {
      const res = await invokeAnalyzeGodEye(roomId, 'retry');
      if (res.ok && res.status) {
        pollCountRef.current = 0;
        setPollLimitReached(false);
        setReport((prev) => ({
          ...prev,
          ...res,
          access: prev?.access,
        }));
        if (onReportStatusChanged) {
          onReportStatusChanged(roomId, res.status);
        }
      } else {
        setActionError(mapGodEyeErrorKo(res.error));
        if (res.error === 'RETRY_LIMIT_REACHED') {
          setReport((prev) => (prev ? { ...prev, can_retry: false, retry_count: 3 } : prev));
        }
      }
    } finally {
      setIsRetrying(false);
    }
  };

  if (!isOpen || !roomId || !report?.facts_json) return null;

  const facts = report.facts_json;
  const ai = report.ai_json ?? null;
  const status = report.status ?? 'generating';
  const isGenerating = status === 'generating';
  const isFallback = status === 'fallback';
  const canRetry = Boolean(report.can_retry && (report.retry_count ?? 0) < 3);

  const highlights = facts.highlights ?? [];
  const safeActiveIdx = Math.min(Math.max(0, activeIdx), Math.max(0, highlights.length - 1));
  const activeHighlight = highlights[safeActiveIdx] ?? null;
  const activeAiHighlight = activeHighlight && ai
    ? ai.highlights.find((item) => item.highlight_id === activeHighlight.highlight_id) ?? null
    : null;

  const makePeelKey = (highlightId: string, seat: number) => `${highlightId}:${seat}`;

  const getUnpeeledCount = (hId: string, targets: typeof activeHighlight.peel_targets) =>
    targets.filter((t) => t.was_hidden_in_game && !revealedKeys.has(makePeelKey(hId, t.seat)))
      .length;

  const activeUnpeeledCount = activeHighlight
    ? getUnpeeledCount(activeHighlight.highlight_id, activeHighlight.peel_targets)
    : 0;
  const isCommentaryLocked = activeUnpeeledCount > 0;

  const handleRevealTarget = (highlightId: string, seat: number) => {
    setRevealedKeys((prev) => {
      const next = new Set(prev);
      next.add(makePeelKey(highlightId, seat));

      // Play subtle celebration chime when the final hidden card of a highlight opens commentary
      if (activeHighlight && activeHighlight.highlight_id === highlightId) {
        const remainingAfter = activeHighlight.peel_targets.filter(
          (t) => t.was_hidden_in_game && !next.has(makePeelKey(highlightId, t.seat)),
        ).length;
        if (remainingAfter === 0) {
          window.setTimeout(() => playBadgeUnlock(), 180);
        }
      }
      return next;
    });
  };

  const handleRevealAllActive = () => {
    if (!activeHighlight) return;
    setRevealedKeys((prev) => {
      const next = new Set(prev);
      for (const t of activeHighlight.peel_targets) {
        if (t.was_hidden_in_game) {
          next.add(makePeelKey(activeHighlight.highlight_id, t.seat));
        }
      }
      return next;
    });
    playBadgeUnlock();
  };

  const matchLabel = facts.match_summary.match_type === 'ranked' ? '공식 랭크전' : '친선전';
  const activeCatMeta = activeHighlight ? getGodEyeCategoryMeta(activeHighlight.category_code) : null;

  return (
    <div
      className="fixed inset-0 z-[65] flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-md p-0 sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="god-eye-report-title"
    >
      <div
        className="w-full sm:max-w-lg max-h-[92dvh] flex flex-col rounded-t-3xl sm:rounded-3xl bg-gradient-to-b from-slate-900 via-[#0c1626] to-slate-950 border-t sm:border border-indigo-400/50 shadow-2xl shadow-indigo-950/70 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Pinned Top Header */}
        <div className="shrink-0 px-4 pt-3.5 pb-3 border-b border-slate-800/90 bg-slate-950/60 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-8 h-8 rounded-xl bg-gradient-to-br from-indigo-500/35 to-cyan-500/25 border border-indigo-400/60 flex items-center justify-center shrink-0">
              <Eye className="w-4 h-4 text-cyan-200" />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h2
                  id="god-eye-report-title"
                  className="text-sm sm:text-base font-black text-slate-50 truncate"
                >
                  AI 신의 시선 리포트
                </h2>
                <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded-full bg-indigo-500/20 border border-indigo-400/45 text-indigo-200 shrink-0">
                  {matchLabel}
                </span>
              </div>
              <p className="text-[10.5px] text-slate-400 truncate">
                유효 {facts.match_summary.valid_hands}핸드 분석
                {facts.match_summary.biggest_pot_hand_no
                  ? ` · 최대 팟 Hand #${facts.match_summary.biggest_pot_hand_no}`
                  : ''}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="리포트 닫기"
            className="w-8 h-8 rounded-xl bg-slate-800/90 hover:bg-slate-700 border border-slate-700 text-slate-300 flex items-center justify-center active:scale-95 touch-manipulation transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Content Body (with Mobile Safe-Zone bottom clearance) */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 pt-3 pb-[calc(4.5rem+env(safe-area-inset-bottom))] sm:pb-6 space-y-3.5">
          {/* Match Summary Headline Card (Instant Facts + Live AI Skeleton/Headline) */}
          <section className="rounded-2xl bg-gradient-to-br from-indigo-950/65 via-slate-900 to-slate-950 border border-indigo-400/40 p-3.5 space-y-2.5">
            {isGenerating ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-cyan-500/15 border border-cyan-400/50 text-[11px] font-extrabold text-cyan-200">
                    <Sparkles className="w-3.5 h-3.5 animate-spin" />
                    <span>AI 심판이 리플레이 판독 중...</span>
                  </span>
                  {pollLimitReached && (
                    <button
                      type="button"
                      disabled={isManualPolling}
                      onClick={() => void handleManualRefreshPoll()}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-600 text-[10.5px] font-bold text-slate-200 active:scale-95 touch-manipulation"
                    >
                      <RefreshCw className={`w-3 h-3 ${isManualPolling ? 'animate-spin' : ''}`} />
                      <span>새로고침</span>
                    </button>
                  )}
                </div>
                <div className="h-5 w-3/4 rounded-lg bg-slate-800/90 animate-pulse" />
                <div className="h-3.5 w-full rounded-lg bg-slate-800/70 animate-pulse" />
                <div className="h-3.5 w-2/3 rounded-lg bg-slate-800/60 animate-pulse" />
              </div>
            ) : ai ? (
              <div className="space-y-1.5 animate-god-eye-unblur">
                <h3 className="text-base sm:text-lg font-black text-amber-300 leading-snug">
                  {ai.match_headline}
                </h3>
                <p className="text-xs sm:text-[13px] text-slate-200 leading-relaxed">
                  {ai.match_one_liner}
                </p>
              </div>
            ) : null}

            {/* Compact Standings Strip (ZERO AI/bot labels — pure nicknames!) */}
            {facts.match_summary.players.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-2 border-t border-white/10">
                {facts.match_summary.players.map((p) => (
                  <span
                    key={`summary-seat-${p.seat}`}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[10.5px] font-bold border ${
                      p.final_rank === 1
                        ? 'bg-amber-400/15 border-amber-400/50 text-amber-200'
                        : 'bg-slate-900/90 border-slate-800 text-slate-300'
                    }`}
                  >
                    {p.final_rank === 1 && <Crown className="w-3 h-3 text-amber-300 shrink-0" />}
                    <span>{p.final_rank ? `${p.final_rank}위` : '-'}</span>
                    <span className="truncate max-w-[78px]">{p.nickname}</span>
                    {facts.match_summary.match_type === 'ranked' && p.lp_delta !== null && (
                      <span
                        className={`font-mono text-[10px] ${
                          p.lp_delta > 0
                            ? 'text-emerald-300'
                            : p.lp_delta < 0
                              ? 'text-rose-300'
                              : 'text-slate-400'
                        }`}
                      >
                        {p.lp_delta > 0 ? `+${p.lp_delta}` : p.lp_delta}
                      </span>
                    )}
                  </span>
                ))}
              </div>
            )}
          </section>

          {/* Fallback Notice Banner + 100% Free Retry Button (when `status === 'fallback'`) */}
          {isFallback && (
            <div className="rounded-2xl bg-amber-950/45 border border-amber-400/45 px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="flex items-start gap-2 min-w-0">
                <AlertCircle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                <p className="text-[11.5px] font-semibold text-amber-100 leading-snug">
                  AI 심판이 잠시 바빠서 속보 요약으로 먼저 보여드려요.
                </p>
              </div>
              {canRetry && (
                <button
                  type="button"
                  disabled={isRetrying}
                  onClick={() => void handleFreeRetry()}
                  className="shrink-0 min-h-[38px] px-3 py-1.5 rounded-xl bg-gradient-to-r from-amber-400 to-cyan-300 hover:from-amber-300 hover:to-cyan-200 text-slate-950 active:scale-[0.98] disabled:opacity-50 touch-manipulation transition flex flex-col items-center justify-center leading-tight shadow-md shadow-amber-950/40"
                >
                  <span className="inline-flex items-center gap-1 text-[11px] font-black">
                    <RefreshCw className={`w-3 h-3 ${isRetrying ? 'animate-spin' : ''}`} />
                    <span>{isRetrying ? '다시 부르는 중...' : '무료로 AI 심판 다시 부르기'}</span>
                  </span>
                  <span className="text-[9.5px] font-extrabold text-slate-800">티켓 차감 없음</span>
                </button>
              )}
            </div>
          )}

          {actionError && (
            <div className="rounded-xl bg-rose-950/70 border border-rose-500/45 px-3 py-2 text-xs font-semibold text-rose-200">
              {actionError}
            </div>
          )}

          {/* Highlight Navigation Tabs (명장면 1 ~ N) */}
          {highlights.length > 0 && (
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1 -mx-1 px-1">
              {highlights.map((h, idx) => {
                const isSelected = idx === safeActiveIdx;
                const cat = getGodEyeCategoryMeta(h.category_code);
                const unpeeled = getUnpeeledCount(h.highlight_id, h.peel_targets);
                return (
                  <button
                    key={h.highlight_id}
                    type="button"
                    onClick={() => setActiveIdx(idx)}
                    className={`relative shrink-0 px-3 py-2 rounded-2xl border text-left transition active:scale-[0.98] touch-manipulation ${
                      isSelected
                        ? 'bg-gradient-to-br from-indigo-900/80 to-slate-900 border-cyan-400/75 shadow-md shadow-cyan-950/50'
                        : 'bg-slate-900/75 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`text-[11px] font-black ${
                          isSelected ? 'text-cyan-200' : 'text-slate-300'
                        }`}
                      >
                        명장면 {idx + 1}
                      </span>
                      <span className="text-[10px] font-mono text-slate-400">#{h.hand_no}</span>
                      {unpeeled > 0 && (
                        <span
                          title="아직 쪼이지 않은 숨겨진 패 있음"
                          className="w-2 h-2 rounded-full bg-amber-400 animate-pulse"
                        />
                      )}
                    </div>
                    <div className={`text-[10px] font-extrabold mt-0.5 ${cat.accentTextClass}`}>
                      {cat.label}
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {/* Active Highlight Content */}
          {activeHighlight && activeCatMeta && (
            <section className="space-y-3">
              {/* Highlight Title & Spoiler-Free Teaser Banner */}
              <div className="rounded-2xl bg-slate-900/90 border border-slate-800 p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`px-2 py-0.5 rounded-full border text-[10.5px] font-extrabold ${activeCatMeta.pillClass}`}
                    >
                      {activeCatMeta.label}
                    </span>
                    <span className="text-[11px] font-mono font-bold text-slate-400">
                      Hand #{activeHighlight.hand_no}
                    </span>
                  </div>
                  <span className="px-2 py-0.5 rounded-lg bg-amber-400/15 border border-amber-400/40 text-[11px] font-mono font-extrabold text-amber-200">
                    {activeHighlight.pot_size.toLocaleString()}칩 · {activeHighlight.pot_in_bb} BB
                  </span>
                </div>

                {activeHighlight.ice_heart_snipe_seats.length > 0 && (
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-cyan-950/80 border border-cyan-300/60 text-[11px] font-black text-cyan-200">
                    <Snowflake className="w-3.5 h-3.5 text-cyan-300 shrink-0" />
                    <span>❄️ 얼음심장 저격 성공!</span>
                  </div>
                )}

                {isGenerating ? (
                  <div className="space-y-1.5 pt-1">
                    <div className="h-4 w-2/3 rounded bg-slate-800 animate-pulse" />
                    <div className="h-3.5 w-full rounded bg-slate-800/70 animate-pulse" />
                  </div>
                ) : activeAiHighlight ? (
                  <div className="space-y-1 pt-0.5">
                    <h4 className="text-sm sm:text-base font-black text-slate-50 leading-snug">
                      {activeAiHighlight.witty_title}
                    </h4>
                    <p className="text-xs font-semibold text-cyan-200/95 leading-relaxed">
                      “{activeAiHighlight.spoiler_teaser}”
                    </p>
                  </div>
                ) : null}

                {/* Fact Board: Community Cards + Key Actions Timeline */}
                <div className="pt-2 border-t border-slate-800/80 space-y-2.5">
                  <div>
                    <div className="text-[10px] font-bold text-slate-400 mb-1.5">
                      공용 보드 카드
                    </div>
                    {activeHighlight.board_cards.length > 0 ? (
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {activeHighlight.board_cards.map((code, idx) => (
                          <PlayingCard
                            key={`board-${activeHighlight.highlight_id}-${idx}-${code}`}
                            code={code}
                            size="sm"
                            deckColorMode={deckColorMode}
                          />
                        ))}
                      </div>
                    ) : (
                      <div className="text-[11px] font-semibold text-slate-400 bg-slate-950/70 border border-slate-800 rounded-xl px-2.5 py-1.5">
                        플랍 진입 전(프리플랍)에서 승부가 갈린 핸드입니다.
                      </div>
                    )}
                  </div>

                  {activeHighlight.key_actions.length > 0 && (
                    <div>
                      <div className="text-[10px] font-bold text-slate-400 mb-1.5">
                        핵심 베팅 흐름
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {activeHighlight.key_actions.map((ka, idx) => (
                          <span
                            key={`ka-${activeHighlight.highlight_id}-${idx}`}
                            className={`inline-flex items-center gap-1 px-2 py-1 rounded-xl border text-[10.5px] font-bold ${
                              ka.is_all_in || ka.action === 'all_in'
                                ? 'bg-rose-500/15 border-rose-400/50 text-rose-200'
                                : ka.action === 'bet' || ka.action === 'raise'
                                  ? 'bg-amber-500/15 border-amber-400/45 text-amber-200'
                                  : ka.action === 'fold'
                                    ? 'bg-slate-900 border-slate-800 text-slate-400'
                                    : 'bg-slate-900/90 border-slate-700 text-slate-200'
                            }`}
                          >
                            <span className="text-[9.5px] text-slate-400">
                              {formatStreetBadgeKo(ka.street)}
                            </span>
                            <span>{ka.nickname}</span>
                            <span>{formatKeyActionLabelKo(ka)}</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Interactive Card Peeling Section */}
              {activeHighlight.peel_targets.length > 0 && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 px-0.5">
                    <span className="text-xs font-extrabold text-cyan-200 flex items-center gap-1.5">
                      <Eye className="w-3.5 h-3.5 text-cyan-300" />
                      <span>
                        {activeUnpeeledCount > 0
                          ? `숨겨진 홀카드 쪼이기 (${activeUnpeeledCount}명 미공개)`
                          : '참가자 홀카드 공개 완료'}
                      </span>
                    </span>

                    {activeUnpeeledCount > 0 && (
                      <button
                        type="button"
                        onClick={handleRevealAllActive}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/50 text-[10.5px] font-extrabold text-amber-200 active:scale-95 touch-manipulation transition"
                      >
                        <Unlock className="w-3 h-3" />
                        <span>모든 숨겨진 패 한 번에 공개</span>
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-2">
                    {activeHighlight.peel_targets.map((target) => (
                      <CardPeelReveal
                        key={makePeelKey(activeHighlight.highlight_id, target.seat)}
                        target={target}
                        isRevealed={revealedKeys.has(
                          makePeelKey(activeHighlight.highlight_id, target.seat),
                        )}
                        deckColorMode={deckColorMode}
                        onReveal={() => handleRevealTarget(activeHighlight.highlight_id, target.seat)}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* Anti-Spoiler Referee Commentary Box */}
              <div className="rounded-2xl bg-gradient-to-br from-slate-900 via-indigo-950/35 to-slate-950 border border-indigo-400/40 p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-black text-indigo-200 flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-amber-300" />
                    <span>심판 중계 해설</span>
                  </span>

                  {!isGenerating && !isCommentaryLocked && activeAiHighlight && (
                    <span className="animate-lp-pop inline-flex items-center px-2.5 py-0.5 rounded-full bg-gradient-to-r from-amber-400/25 to-fuchsia-500/25 border border-amber-400/60 text-[10.5px] font-black text-amber-200">
                      {activeAiHighlight.mvp_reaction}
                    </span>
                  )}
                </div>

                {isGenerating ? (
                  <div className="space-y-2 py-1">
                    <p className="text-[11px] font-bold text-cyan-300/90">
                      AI 심판이 이 장면의 승부 포인트를 정리하고 있어요...
                    </p>
                    <div className="h-3.5 w-full rounded bg-slate-800/80 animate-pulse" />
                    <div className="h-3.5 w-5/6 rounded bg-slate-800/70 animate-pulse" />
                    <div className="h-3.5 w-2/3 rounded bg-slate-800/60 animate-pulse" />
                  </div>
                ) : isCommentaryLocked ? (
                  <div className="relative rounded-xl overflow-hidden bg-slate-950/85 border border-cyan-500/35 p-3.5">
                    {/* Blurred dummy text — never exposes real spoiler text in screen DOM before reveal! */}
                    <div
                      aria-hidden="true"
                      className="blur-md select-none pointer-events-none space-y-1.5 opacity-45"
                    >
                      <p className="text-xs text-slate-300">
                        숨겨진 패의 정체가 공개되는 순간 테이블을 뒤집어 놓은 결정적 한 방의
                        비하인드 해설이 펼쳐집니다.
                      </p>
                      <p className="text-xs text-slate-400">
                        과연 배짱 승부였을까요, 아니면 눈물의 큰 패 접기였을까요?
                      </p>
                    </div>

                    {/* Lock Overlay */}
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-slate-950/55 px-3 text-center">
                      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-900/95 border border-cyan-400/55 text-[11px] font-extrabold text-cyan-100 shadow-lg">
                        <Lock className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                        <span>숨겨진 카드를 쪼여 확인하면 심판 해설이 열립니다</span>
                      </span>
                    </div>
                  </div>
                ) : activeAiHighlight ? (
                  <div className="animate-god-eye-unblur space-y-2">
                    <p className="text-xs sm:text-[13.5px] text-slate-100 leading-relaxed font-medium">
                      {activeAiHighlight.commentary}
                    </p>
                  </div>
                ) : (
                  <p className="text-xs text-slate-400">해설 데이터를 준비 중입니다.</p>
                )}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
