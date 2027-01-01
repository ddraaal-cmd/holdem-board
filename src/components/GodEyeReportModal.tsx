import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Crown,
  Eye,
  Flame,
  Lock,
  Mic,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Snowflake,
  Sparkles,
  Unlock,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  type GodEyeAnalyzeResponse,
  type GodEyePeelTarget,
  type GodEyeQuota,
  type GodEyeReportStatus,
  extractQuotaPatchFromResponse,
  formatKeyActionLabelKo,
  formatStreetBadgeKo,
  getGodEyeCategoryMeta,
  invokeAnalyzeGodEye,
  isPeelTargetRevealed,
  makeCardPeelKey,
  mapGodEyeErrorKo,
  requiresPeelForTarget,
  resolveCardPeelBadgeKind,
} from '../lib/godEyeService';
import { loadDeckColorMode } from '../lib/uiPrefs';
import {
  getSharedGodEyeAudio,
  isAutoPlayBlockedError,
  shouldAutoPlayHighlightAudio,
  stopGodEyeAudio,
  unlockGodEyeAudio,
} from '../utils/godEyeAudio';
import { isSoundEnabled, playBadgeUnlock } from '../utils/soundEngine';
import { CardPeelReveal } from './CardPeelReveal';
import { PlayingCard } from './PlayingCard';

interface GodEyeReportModalProps {
  isOpen: boolean;
  roomId: string | null;
  initialResponse: GodEyeAnalyzeResponse | null;
  audioElement?: HTMLAudioElement | null;
  /** Optional current user's seat index (exact match for `내 패` badge from FinalStandings). */
  mySeat?: number | null;
  /** Optional current user's nickname (fallback match for `내 패` badge from RecentMatchesModal). */
  myNickname?: string | null;
  onClose: () => void;
  onQuotaUpdated?: (patch: Partial<GodEyeQuota>) => void;
  onReportStatusChanged?: (roomId: string, status: GodEyeReportStatus) => void;
}

const POLL_INTERVAL_MS = 2500;
const MAX_AUTO_POLLS = 24;

export function GodEyeReportModal({
  isOpen,
  roomId,
  initialResponse,
  audioElement,
  mySeat = null,
  myNickname = null,
  onClose,
  onQuotaUpdated,
  onReportStatusChanged,
}: GodEyeReportModalProps) {
  const [report, setReport] = useState<GodEyeAnalyzeResponse | null>(initialResponse);
  const [activeIdx, setActiveIdx] = useState(0);
  // Single source of truth for card peel state within one modal-open session (`${highlightId}:${seat}:${cardIndex}`)
  const [revealedCardKeys, setRevealedCardKeys] = useState<Set<string>>(() => new Set());
  const [isRetrying, setIsRetrying] = useState(false);
  const [isManualPolling, setIsManualPolling] = useState(false);
  const [pollLimitReached, setPollLimitReached] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Step 4-4: Voice narration playback & MP3 Blob preload state
  const [voiceEnabled, setVoiceEnabled] = useState<boolean>(() => isSoundEnabled());
  const [blobUrls, setBlobUrls] = useState<Record<string, string>>({});
  const [preloadingIds, setPreloadingIds] = useState<Set<string>>(() => new Set());
  const [playingHighlightId, setPlayingHighlightId] = useState<string | null>(null);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [autoplayBlockedHighlightId, setAutoplayBlockedHighlightId] = useState<string | null>(null);

  const pollCountRef = useRef(0);
  const revealedCardKeysRef = useRef<Set<string>>(new Set());
  const blobUrlsRef = useRef<Record<string, string>>({});
  const inFlightPreloadRef = useRef<Set<string>>(new Set());
  const preloadSessionIdRef = useRef(0);
  const playedHighlightIdsRef = useRef<Set<string>>(new Set());
  const playbackTokenRef = useRef(0);

  const deckColorMode = useMemo(() => loadDeckColorMode(), [isOpen]);

  const resolveAudio = useCallback(
    (): HTMLAudioElement | null => audioElement ?? getSharedGodEyeAudio(),
    [audioElement],
  );

  const stopCurrentPlayback = useCallback(() => {
    playbackTokenRef.current += 1;
    const audio = resolveAudio();
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.onpause = null;
      stopGodEyeAudio(audio);
    }
    setPlayingHighlightId(null);
    setIsSpeaking(false);
    setIsPaused(false);
    setAutoplayBlockedHighlightId(null);
  }, [resolveAudio]);

  const revokeAllPreloadedBlobs = useCallback(() => {
    preloadSessionIdRef.current += 1;
    const current = blobUrlsRef.current;
    for (const url of Object.values(current)) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors
      }
    }
    blobUrlsRef.current = {};
    inFlightPreloadRef.current.clear();
    setBlobUrls({});
    setPreloadingIds(new Set());
  }, []);

  // Ensure audio stops and Blob URLs are revoked cleanly on unmount
  useEffect(() => {
    return () => {
      playbackTokenRef.current += 1;
      const audio = resolveAudio();
      if (audio) {
        audio.onended = null;
        audio.onerror = null;
        audio.onpause = null;
        stopGodEyeAudio(audio);
      }
      for (const url of Object.values(blobUrlsRef.current)) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke errors
        }
      }
      blobUrlsRef.current = {};
    };
  }, [resolveAudio]);

  // Reset modal view, card-peel state, audio state & preloaded blobs whenever opened/closed/changed
  useEffect(() => {
    if (!isOpen) {
      stopCurrentPlayback();
      revokeAllPreloadedBlobs();
      playedHighlightIdsRef.current.clear();
      revealedCardKeysRef.current = new Set();
      setRevealedCardKeys(new Set());
      return;
    }

    stopCurrentPlayback();
    revokeAllPreloadedBlobs();
    playedHighlightIdsRef.current.clear();

    setReport(initialResponse);
    setActiveIdx(0);
    revealedCardKeysRef.current = new Set();
    setRevealedCardKeys(new Set());
    setIsRetrying(false);
    setIsManualPolling(false);
    setPollLimitReached(false);
    setActionError(null);
    setVoiceEnabled(isSoundEnabled());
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
  }, [isOpen, roomId, initialResponse, stopCurrentPlayback, revokeAllPreloadedBlobs]);

  const handleClose = useCallback(() => {
    stopCurrentPlayback();
    onClose();
  }, [stopCurrentPlayback, onClose]);

  // Close cleanly on ESC key (immediately stopping audio)
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, handleClose]);

  const runPollOnce = useCallback(
    async (targetRoomId: string): Promise<GodEyeAnalyzeResponse | null> => {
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
        return res;
      }
      if (res.error) {
        setActionError(mapGodEyeErrorKo(res.error));
      }
      return null;
    },
    [onReportStatusChanged],
  );

  // Automatic 2.5s polling while text OR Leda audio is generating (max 24 polls / ~60s)
  const needsBackgroundPolling =
    report?.status === 'generating' || report?.audio_status === 'generating';

  useEffect(() => {
    if (!isOpen || !roomId || !needsBackgroundPolling) return;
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

      void runPollOnce(roomId).then((nextRes) => {
        if (cancelled || !nextRes) return;
        const stillWorking =
          nextRes.status === 'generating' || nextRes.audio_status === 'generating';
        if (!stillWorking) {
          window.clearInterval(timer);
          setPollLimitReached(false);
        }
      });
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [isOpen, roomId, needsBackgroundPolling, pollLimitReached, runPollOnce]);

  // Preload signed MP3 URLs into in-memory Blob URLs as soon as `audio_urls` arrives
  const safeAudioUrls = useMemo<Record<string, string>>(() => {
    const raw = report?.audio_urls;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return raw;
  }, [report?.audio_urls]);

  useEffect(() => {
    if (!isOpen) return;
    const entries = Object.entries(safeAudioUrls).filter(
      ([hId, signedUrl]) =>
        Boolean(hId) &&
        typeof signedUrl === 'string' &&
        signedUrl.length > 0 &&
        !blobUrlsRef.current[hId] &&
        !inFlightPreloadRef.current.has(hId),
    );
    if (entries.length === 0) return;

    const sessionId = preloadSessionIdRef.current;

    for (const [hId, signedUrl] of entries) {
      inFlightPreloadRef.current.add(hId);
      setPreloadingIds((prev) => {
        const next = new Set(prev);
        next.add(hId);
        return next;
      });

      void fetch(signedUrl)
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP_${res.status}`);
          const rawBlob = await res.blob();
          const audioBlob =
            rawBlob.type && rawBlob.type.startsWith('audio/')
              ? rawBlob
              : new Blob([rawBlob], { type: 'audio/mpeg' });
          const objectUrl = URL.createObjectURL(audioBlob);

          if (preloadSessionIdRef.current !== sessionId) {
            URL.revokeObjectURL(objectUrl);
            return;
          }

          blobUrlsRef.current[hId] = objectUrl;
          setBlobUrls((prev) => ({ ...prev, [hId]: objectUrl }));
        })
        .catch(() => {
          // Graceful fallback: direct signed URL remains usable if Blob preload fails
        })
        .finally(() => {
          inFlightPreloadRef.current.delete(hId);
          if (preloadSessionIdRef.current === sessionId) {
            setPreloadingIds((prev) => {
              if (!prev.has(hId)) return prev;
              const next = new Set(prev);
              next.delete(hId);
              return next;
            });
          }
        });
    }
  }, [isOpen, safeAudioUrls]);

  const playHighlightAudio = useCallback(
    async (
      highlightId: string,
      opts: { isAutoPlay: boolean; overrideSrc?: string },
    ): Promise<boolean> => {
      const src =
        opts.overrideSrc ??
        blobUrlsRef.current[highlightId] ??
        safeAudioUrls[highlightId];

      if (!src) return false;
      if (opts.isAutoPlay && playedHighlightIdsRef.current.has(highlightId)) {
        return false;
      }

      const audio = resolveAudio();
      if (!audio) return false;

      // Mark immediately so overlapping renders never double-autoplay the same highlight
      playedHighlightIdsRef.current.add(highlightId);

      playbackTokenRef.current += 1;
      const token = playbackTokenRef.current;

      audio.onended = null;
      audio.onerror = null;
      audio.onpause = null;
      stopGodEyeAudio(audio);

      audio.muted = false;
      audio.src = src;

      let usedSignedUrlFallback = false;
      const attemptSignedUrlFallback = async (): Promise<boolean> => {
        const fallbackSignedUrl = safeAudioUrls[highlightId];
        const currentSrc = audio.currentSrc || audio.src || src;
        if (
          usedSignedUrlFallback ||
          !currentSrc.startsWith('blob:') ||
          !fallbackSignedUrl ||
          fallbackSignedUrl.startsWith('blob:')
        ) {
          return false;
        }
        usedSignedUrlFallback = true;
        audio.src = fallbackSignedUrl;
        try {
          await audio.play();
          if (playbackTokenRef.current !== token) {
            stopGodEyeAudio(audio);
            return false;
          }
          setIsSpeaking(true);
          setIsPaused(false);
          setAutoplayBlockedHighlightId(null);
          return true;
        } catch (fallbackErr) {
          if (playbackTokenRef.current !== token) return false;
          setIsSpeaking(false);
          setIsPaused(false);
          setPlayingHighlightId(null);
          if (isAutoPlayBlockedError(fallbackErr)) {
            setAutoplayBlockedHighlightId(highlightId);
          }
          return false;
        }
      };

      audio.onended = () => {
        if (playbackTokenRef.current !== token) return;
        setIsSpeaking(false);
        setIsPaused(false);
        setPlayingHighlightId(null);
      };

      audio.onpause = () => {
        if (playbackTokenRef.current !== token) return;
        if (!audio.ended) {
          setIsSpeaking(false);
          setIsPaused(true);
        }
      };

      audio.onerror = () => {
        if (playbackTokenRef.current !== token) return;
        const fallbackSignedUrl = safeAudioUrls[highlightId];
        const currentSrc = audio.currentSrc || audio.src || src;
        if (
          !usedSignedUrlFallback &&
          currentSrc.startsWith('blob:') &&
          fallbackSignedUrl &&
          !fallbackSignedUrl.startsWith('blob:')
        ) {
          void attemptSignedUrlFallback();
          return;
        }
        setIsSpeaking(false);
        setIsPaused(false);
        setPlayingHighlightId(null);
      };

      setPlayingHighlightId(highlightId);
      setIsSpeaking(true);
      setIsPaused(false);
      setAutoplayBlockedHighlightId(null);

      try {
        await audio.play();
        if (playbackTokenRef.current !== token) {
          stopGodEyeAudio(audio);
          return false;
        }
        return true;
      } catch (err) {
        if (playbackTokenRef.current !== token) return false;
        if (!isAutoPlayBlockedError(err) && src.startsWith('blob:')) {
          const recovered = await attemptSignedUrlFallback();
          if (recovered) return true;
          if (usedSignedUrlFallback) return false;
        }
        setIsSpeaking(false);
        setIsPaused(false);
        setPlayingHighlightId(null);
        if (isAutoPlayBlockedError(err)) {
          setAutoplayBlockedHighlightId(highlightId);
        }
        return false;
      }
    },
    [safeAudioUrls, resolveAudio],
  );

  const handlePauseAudio = useCallback(() => {
    const audio = resolveAudio();
    if (!audio) return;
    try {
      audio.pause();
      setIsSpeaking(false);
      setIsPaused(true);
    } catch {
      // Ignore pause errors
    }
  }, [resolveAudio]);

  const handleResumeAudio = useCallback(async () => {
    const audio = resolveAudio();
    if (!audio || !playingHighlightId) return;
    setVoiceEnabled(true);
    setAutoplayBlockedHighlightId(null);
    try {
      await audio.play();
      setIsSpeaking(true);
      setIsPaused(false);
    } catch (err) {
      if (isAutoPlayBlockedError(err)) {
        setAutoplayBlockedHighlightId(playingHighlightId);
      }
    }
  }, [playingHighlightId, resolveAudio]);

  const handleReplayActiveHighlight = useCallback(
    (highlightId: string) => {
      setVoiceEnabled(true);
      const src = blobUrlsRef.current[highlightId] ?? safeAudioUrls[highlightId];
      if (!src) return;
      void playHighlightAudio(highlightId, { isAutoPlay: false, overrideSrc: src });
    },
    [playHighlightAudio, safeAudioUrls],
  );

  const handleToggleVoiceEnabled = useCallback(() => {
    const next = !voiceEnabled;
    setVoiceEnabled(next);
    if (!next) {
      stopCurrentPlayback();
    } else {
      unlockGodEyeAudio();
    }
  }, [voiceEnabled, stopCurrentPlayback]);

  const handleSelectTab = useCallback(
    (idx: number) => {
      if (idx === activeIdx) return;
      stopCurrentPlayback();
      if (voiceEnabled) {
        unlockGodEyeAudio();
      }
      setActiveIdx(idx);
    },
    [activeIdx, voiceEnabled, stopCurrentPlayback],
  );

  const handleManualRefreshPoll = async () => {
    if (!roomId || isManualPolling) return;
    setActionError(null);
    setIsManualPolling(true);
    try {
      pollCountRef.current = 0;
      const nextRes = await runPollOnce(roomId);
      if (nextRes && (nextRes.status === 'generating' || nextRes.audio_status === 'generating')) {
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
    stopCurrentPlayback();
    revokeAllPreloadedBlobs();
    playedHighlightIdsRef.current.clear();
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

  const facts = report?.facts_json ?? null;
  const ai = report?.ai_json ?? null;
  const status = report?.status ?? 'generating';
  const audioStatus = report?.audio_status ?? 'unavailable';
  const isGenerating = status === 'generating';
  const isFallback = status === 'fallback';
  const canRetry = Boolean(report?.can_retry && (report?.retry_count ?? 0) < 3);

  const highlights = Array.isArray(facts?.highlights) ? facts.highlights : [];
  const summaryPlayers = Array.isArray(facts?.match_summary?.players)
    ? facts.match_summary.players
    : [];
  const aiHighlights = Array.isArray(ai?.highlights) ? ai.highlights : [];

  const safeActiveIdx = Math.min(Math.max(0, activeIdx), Math.max(0, highlights.length - 1));
  const activeHighlight = highlights[safeActiveIdx] ?? null;
  const activeAiHighlight = activeHighlight
    ? aiHighlights.find((item) => item.highlight_id === activeHighlight.highlight_id) ?? null
    : null;

  const activePeelTargets = Array.isArray(activeHighlight?.peel_targets)
    ? activeHighlight.peel_targets
    : [];
  const activeBoardCards = Array.isArray(activeHighlight?.board_cards)
    ? activeHighlight.board_cards
    : [];
  const activeKeyActions = Array.isArray(activeHighlight?.key_actions)
    ? activeHighlight.key_actions
    : [];
  const activeSnipeSeats = Array.isArray(activeHighlight?.ice_heart_snipe_seats)
    ? activeHighlight.ice_heart_snipe_seats
    : [];

  const getUnpeeledCount = (
    hId: string,
    targets: NonNullable<typeof activeHighlight>['peel_targets'] | null | undefined,
    cardKeySet: ReadonlySet<string> = revealedCardKeys,
  ) =>
    (Array.isArray(targets) ? targets : []).filter(
      (t) =>
        requiresPeelForTarget(t, mySeat, myNickname) &&
        !isPeelTargetRevealed(hId, t, cardKeySet, mySeat, myNickname),
    ).length;

  const activeUnpeeledCount = activeHighlight
    ? getUnpeeledCount(activeHighlight.highlight_id, activePeelTargets, revealedCardKeys)
    : 0;
  const isCommentaryLocked = activeUnpeeledCount > 0;

  // Prefer in-memory Blob URL for zero-latency playback; fall back to signed URL once preload settles
  const activeHighlightId = activeHighlight?.highlight_id ?? null;
  const activeSignedUrl = activeHighlightId ? safeAudioUrls[activeHighlightId] ?? null : null;
  const activeBlobUrl = activeHighlightId ? blobUrls[activeHighlightId] ?? null : null;
  const isPreloadingActive = activeHighlightId ? preloadingIds.has(activeHighlightId) : false;
  const activeReadyAudioSrc =
    activeBlobUrl ?? (!isPreloadingActive && activeSignedUrl ? activeSignedUrl : null);
  const activeAnyAudioSrc = activeBlobUrl ?? activeSignedUrl;

  const isAudioStillPreparing =
    audioStatus === 'generating' ||
    (audioStatus === 'ready' && Boolean(activeSignedUrl) && isPreloadingActive);

  // Strict Auto-Play Effect:
  //   - Fires on pure-showdown highlights (0 hidden cards) right upon entering the tab
  //   - Fires immediately when preloaded audio arrives AFTER user finished peeling all hidden cards
  //   - NEVER fires if >= 1 hidden card remains unpeeled or if already in `playedHighlightIds`
  useEffect(() => {
    if (!isOpen || !activeHighlightId) return;
    const canAutoPlay = shouldAutoPlayHighlightAudio({
      highlightId: activeHighlightId,
      isGeneratingText: isGenerating,
      unpeeledHiddenCount: activeUnpeeledCount,
      voiceEnabled,
      hasAudioSource: Boolean(activeReadyAudioSrc),
      alreadyPlayedIds: playedHighlightIdsRef.current,
    });

    if (canAutoPlay && activeReadyAudioSrc) {
      void playHighlightAudio(activeHighlightId, {
        isAutoPlay: true,
        overrideSrc: activeReadyAudioSrc,
      });
    }
  }, [
    isOpen,
    activeHighlightId,
    isGenerating,
    activeUnpeeledCount,
    voiceEnabled,
    activeReadyAudioSrc,
    playHighlightAudio,
  ]);

  if (!isOpen || !roomId || !facts) return null;

  const handleRevealTarget = (highlightId: string, target: GodEyePeelTarget) => {
    const nextKeys = new Set(revealedCardKeysRef.current);
    const cardCount = Math.max(1, Array.isArray(target.hole_cards) ? target.hole_cards.length : 0);
    for (let cardIdx = 0; cardIdx < cardCount; cardIdx += 1) {
      nextKeys.add(makeCardPeelKey(highlightId, target.seat, cardIdx));
    }
    revealedCardKeysRef.current = nextKeys;
    setRevealedCardKeys(nextKeys);

    if (!activeHighlight || activeHighlight.highlight_id !== highlightId) return;

    // STRICT TIMING GUARD: Only trigger when remaining unpeeled hidden cards hits ZERO!
    const remainingAfter = getUnpeeledCount(highlightId, activePeelTargets, nextKeys);

    if (remainingAfter > 0) {
      // 1 of 2+ hidden cards revealed -> keep audio unlocked for final reveal, NEVER play yet!
      if (voiceEnabled) {
        unlockGodEyeAudio();
      }
      return;
    }

    const immediateSrc = activeReadyAudioSrc ?? activeAnyAudioSrc;
    const canPlayNow = shouldAutoPlayHighlightAudio({
      highlightId,
      isGeneratingText: isGenerating,
      unpeeledHiddenCount: 0,
      voiceEnabled,
      hasAudioSource: Boolean(immediateSrc),
      alreadyPlayedIds: playedHighlightIdsRef.current,
    });

    if (canPlayNow && immediateSrc) {
      // Invoke directly inside pointer/click gesture for maximum iOS Safari reliability
      void playHighlightAudio(highlightId, {
        isAutoPlay: true,
        overrideSrc: immediateSrc,
      });
    } else if (!voiceEnabled || audioStatus === 'unavailable') {
      window.setTimeout(() => playBadgeUnlock(), 180);
    }
  };

  const handleRevealAllActive = () => {
    if (!activeHighlight) return;
    const hId = activeHighlight.highlight_id;
    const nextKeys = new Set(revealedCardKeysRef.current);
    for (const t of activePeelTargets) {
      if (requiresPeelForTarget(t, mySeat, myNickname)) {
        const cardCount = Math.max(1, Array.isArray(t.hole_cards) ? t.hole_cards.length : 0);
        for (let cardIdx = 0; cardIdx < cardCount; cardIdx += 1) {
          nextKeys.add(makeCardPeelKey(hId, t.seat, cardIdx));
        }
      }
    }
    revealedCardKeysRef.current = nextKeys;
    setRevealedCardKeys(nextKeys);

    const immediateSrc = activeReadyAudioSrc ?? activeAnyAudioSrc;
    const canPlayNow = shouldAutoPlayHighlightAudio({
      highlightId: hId,
      isGeneratingText: isGenerating,
      unpeeledHiddenCount: 0,
      voiceEnabled,
      hasAudioSource: Boolean(immediateSrc),
      alreadyPlayedIds: playedHighlightIdsRef.current,
    });

    if (canPlayNow && immediateSrc) {
      void playHighlightAudio(hId, {
        isAutoPlay: true,
        overrideSrc: immediateSrc,
      });
    } else if (!voiceEnabled || audioStatus === 'unavailable') {
      playBadgeUnlock();
    }
  };

  const matchLabel = facts.match_summary.match_type === 'ranked' ? '공식 랭크전' : '친선전';
  const activeCatMeta = activeHighlight ? getGodEyeCategoryMeta(activeHighlight.category_code) : null;
  const isThisSpeaking = Boolean(activeHighlightId && playingHighlightId === activeHighlightId && isSpeaking);
  const isThisPaused = Boolean(activeHighlightId && playingHighlightId === activeHighlightId && isPaused);
  const isThisAutoplayBlocked = Boolean(
    activeHighlightId && autoplayBlockedHighlightId === activeHighlightId,
  );

  return (
    <div
      className="fixed inset-0 z-[65] flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-md p-0 sm:p-4"
      onClick={handleClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="god-eye-report-title"
    >
      <div
        className="w-full sm:max-w-lg max-h-[92dvh] flex flex-col rounded-t-3xl sm:rounded-3xl bg-gradient-to-b from-slate-900 via-[#0c1626] to-slate-950 border-t sm:border border-indigo-400/50 shadow-2xl shadow-indigo-950/70 overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Pinned Top Header with Global Voice Toggle */}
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

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handleToggleVoiceEnabled}
              aria-pressed={voiceEnabled}
              aria-label={voiceEnabled ? '성우 음성 음소거' : '성우 음성 켜기'}
              className={`h-8 px-2.5 rounded-xl border text-[10.5px] font-extrabold inline-flex items-center gap-1 active:scale-95 touch-manipulation transition ${
                voiceEnabled
                  ? 'bg-cyan-500/15 border-cyan-400/55 text-cyan-200 hover:bg-cyan-500/25'
                  : 'bg-slate-800/90 border-slate-700 text-slate-400 hover:text-slate-200'
              }`}
            >
              {voiceEnabled ? (
                <>
                  <Volume2 className="w-3.5 h-3.5 text-cyan-300 shrink-0" />
                  <span>성우 ON</span>
                </>
              ) : (
                <>
                  <VolumeX className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span>음소거</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleClose}
              aria-label="리포트 닫기"
              className="w-8 h-8 rounded-xl bg-slate-800/90 hover:bg-slate-700 border border-slate-700 text-slate-300 flex items-center justify-center active:scale-95 touch-manipulation transition shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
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
            {summaryPlayers.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-2 border-t border-white/10">
                {summaryPlayers.map((p) => (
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

          {/* Highlight Navigation Tabs (기본 3개 + 초특급 보너스 1개) */}
          {highlights.length > 0 && (
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1 -mx-1 px-1">
              {highlights.map((h, idx) => {
                const isSelected = idx === safeActiveIdx;
                const cat = getGodEyeCategoryMeta(h.category_code);
                const unpeeled = getUnpeeledCount(h.highlight_id, h.peel_targets);
                const isBonus = Boolean(h.is_bonus);
                return (
                  <button
                    key={h.highlight_id}
                    type="button"
                    onClick={() => handleSelectTab(idx)}
                    className={`relative shrink-0 px-3 py-2 rounded-2xl border text-left transition active:scale-[0.98] touch-manipulation ${
                      isSelected
                        ? isBonus
                          ? 'bg-gradient-to-br from-orange-950/85 via-amber-950/70 to-slate-900 border-orange-400/80 shadow-md shadow-orange-950/60'
                          : 'bg-gradient-to-br from-indigo-900/80 to-slate-900 border-cyan-400/75 shadow-md shadow-cyan-950/50'
                        : isBonus
                          ? 'bg-slate-900/85 border-orange-500/40 hover:border-orange-400/70'
                          : 'bg-slate-900/75 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`text-[11px] font-black ${
                          isSelected
                            ? isBonus
                              ? 'text-orange-200'
                              : 'text-cyan-200'
                            : 'text-slate-300'
                        }`}
                      >
                        명장면 {idx + 1}
                      </span>
                      <span className="text-[10px] font-mono text-slate-400">#{h.hand_no}</span>
                      {isBonus && (
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded-full bg-orange-500/25 border border-orange-400/65 text-[9.5px] font-black text-orange-200">
                          🔥 보너스
                        </span>
                      )}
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
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span
                      className={`px-2 py-0.5 rounded-full border text-[10.5px] font-extrabold ${activeCatMeta.pillClass}`}
                    >
                      {activeCatMeta.label}
                    </span>
                    {activeHighlight.is_bonus && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-gradient-to-r from-orange-500/25 to-amber-500/25 border border-orange-400/65 text-[10px] font-black text-orange-200">
                        <Flame className="w-3 h-3 text-orange-300 shrink-0" />
                        <span>초특급 보너스</span>
                      </span>
                    )}
                    <span className="text-[11px] font-mono font-bold text-slate-400">
                      Hand #{activeHighlight.hand_no}
                    </span>
                  </div>
                  <span className="px-2 py-0.5 rounded-lg bg-amber-400/15 border border-amber-400/40 text-[11px] font-mono font-extrabold text-amber-200">
                    {activeHighlight.pot_size.toLocaleString()}칩 · {activeHighlight.pot_in_bb} BB
                  </span>
                </div>

                {activeSnipeSeats.length > 0 && (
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
                    {activeBoardCards.length > 0 ? (
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {activeBoardCards.map((code, idx) => (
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

                  {activeKeyActions.length > 0 && (
                    <div>
                      <div className="text-[10px] font-bold text-slate-400 mb-1.5">
                        핵심 베팅 흐름
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {activeKeyActions.map((ka, idx) => (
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
              {activePeelTargets.length > 0 && (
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
                    {activePeelTargets.map((target) => {
                      const targetRevealed = isPeelTargetRevealed(
                        activeHighlight.highlight_id,
                        target,
                        revealedCardKeys,
                        mySeat,
                        myNickname,
                      );
                      const badgeKind = resolveCardPeelBadgeKind(
                        activeHighlight.highlight_id,
                        target,
                        revealedCardKeys,
                        mySeat,
                        myNickname,
                      );
                      return (
                        <CardPeelReveal
                          key={`${activeHighlight.highlight_id}:${target.seat}`}
                          target={target}
                          isRevealed={targetRevealed}
                          badgeKind={badgeKind}
                          deckColorMode={deckColorMode}
                          onReveal={() => handleRevealTarget(activeHighlight.highlight_id, target)}
                        />
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Anti-Spoiler Referee Commentary Box + Leda Voice Narration Controls */}
              <div className="rounded-2xl bg-gradient-to-br from-slate-900 via-indigo-950/35 to-slate-950 border border-indigo-400/40 p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-black text-indigo-200 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-amber-300" />
                      <span>심판 중계 해설</span>
                    </span>

                    {/* Live Speaking Equalizer Wave */}
                    {isThisSpeaking && (
                      <span
                        aria-label="심판 음성 재생 중"
                        className="inline-flex items-end gap-[2.5px] h-3.5 px-1.5 py-0.5 rounded-full bg-cyan-500/20 border border-cyan-400/50"
                      >
                        <span
                          className="w-[2.5px] h-2.5 rounded-full bg-cyan-300 god-eye-wave-bar"
                          style={{ animationDelay: '0ms' }}
                        />
                        <span
                          className="w-[2.5px] h-3 rounded-full bg-amber-300 god-eye-wave-bar"
                          style={{ animationDelay: '160ms' }}
                        />
                        <span
                          className="w-[2.5px] h-2 rounded-full bg-cyan-300 god-eye-wave-bar"
                          style={{ animationDelay: '320ms' }}
                        />
                        <span
                          className="w-[2.5px] h-2.5 rounded-full bg-emerald-300 god-eye-wave-bar"
                          style={{ animationDelay: '480ms' }}
                        />
                      </span>
                    )}
                  </div>

                  {/* Right side: Voice Controls OR MVP Reaction */}
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {!isGenerating && !isCommentaryLocked && activeHighlightId && (
                      <>
                        {voiceEnabled && isAudioStillPreparing && !activeReadyAudioSrc && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-500/20 border border-indigo-400/45 text-[10px] font-extrabold text-cyan-200 animate-pulse">
                            <Mic className="w-3 h-3 text-cyan-300 shrink-0" />
                            <span>🎙️ 심판 음성 준비 중...</span>
                          </span>
                        )}

                        {isThisSpeaking && (
                          <button
                            type="button"
                            onClick={handlePauseAudio}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-800/95 hover:bg-slate-700 border border-cyan-400/50 text-[10px] font-extrabold text-cyan-200 active:scale-95 touch-manipulation transition"
                          >
                            <Pause className="w-3 h-3" />
                            <span>일시정지</span>
                          </button>
                        )}

                        {isThisPaused && (
                          <button
                            type="button"
                            onClick={() => void handleResumeAudio()}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/60 text-[10px] font-extrabold text-cyan-100 active:scale-95 touch-manipulation transition"
                          >
                            <Play className="w-3 h-3" />
                            <span>이어 듣기</span>
                          </button>
                        )}

                        {activeAnyAudioSrc && !isThisAutoplayBlocked && (
                          <button
                            type="button"
                            onClick={() => handleReplayActiveHighlight(activeHighlightId)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-800/90 hover:bg-slate-700 border border-slate-600 text-[10px] font-extrabold text-slate-200 active:scale-95 touch-manipulation transition"
                          >
                            <RotateCcw className="w-3 h-3 text-amber-300" />
                            <span>다시 듣기</span>
                          </button>
                        )}
                      </>
                    )}

                    {!isGenerating && !isCommentaryLocked && activeAiHighlight && (
                      <span className="animate-lp-pop inline-flex items-center px-2.5 py-0.5 rounded-full bg-gradient-to-r from-amber-400/25 to-fuchsia-500/25 border border-amber-400/60 text-[10.5px] font-black text-amber-200">
                        {activeAiHighlight.mvp_reaction}
                      </span>
                    )}
                  </div>
                </div>

                {/* Quiet 1-Click Fallback Pill ONLY when Browser Autoplay Raises NotAllowedError */}
                {!isGenerating &&
                  !isCommentaryLocked &&
                  activeHighlightId &&
                  isThisAutoplayBlocked &&
                  activeAnyAudioSrc && (
                    <button
                      type="button"
                      onClick={() => handleReplayActiveHighlight(activeHighlightId)}
                      className="w-full py-2 px-3 rounded-xl bg-gradient-to-r from-cyan-500/20 to-indigo-500/25 hover:from-cyan-500/30 hover:to-indigo-500/35 border border-cyan-400/60 text-xs font-extrabold text-cyan-100 flex items-center justify-center gap-1.5 active:scale-[0.99] touch-manipulation transition"
                    >
                      <Volume2 className="w-4 h-4 text-cyan-300 shrink-0" />
                      <span>🔊 탭해서 심판 음성 듣기</span>
                    </button>
                  )}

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
