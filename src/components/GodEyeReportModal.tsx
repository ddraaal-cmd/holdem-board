import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Crown,
  Eye,
  Flame,
  Loader2,
  Lock,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Snowflake,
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
  requiresPeelForTarget,
  resolveCardPeelBadgeKind,
} from '../lib/godEyeService';
import {
  DEEP_REPORT_LOADING_INTERVAL_MS,
  DEEP_REPORT_LOADING_MESSAGES,
  DEEP_REPORT_WAIT_TIMEOUT_MS,
  buildHighlightTextSignature,
  buildInstantMatchFlashSummary,
  formatGodEyeDisplayText,
  formatMatchSummaryScoreDelta,
  makeGodEyeAudioCacheKey,
  resolveDeepReportViewState,
} from '../lib/godEyeText';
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
  /** Optional current user's Supabase Auth user_id (exact match for viewer summary & row highlight). */
  myUserId?: string | null;
  /** Optional current user's seat index (exact match for `내 패` badge from FinalStandings). */
  mySeat?: number | null;
  /** Optional current user's nickname (fallback match for `내 패` badge from RecentMatchesModal). */
  myNickname?: string | null;
  onClose: () => void;
  onQuotaUpdated?: (patch: Partial<GodEyeQuota>) => void;
  onReportStatusChanged?: (roomId: string, status: GodEyeReportStatus) => void;
}

const POLL_INTERVAL_MS = 2_500;
const AUDIO_POLL_TIMEOUT_MS = 20_000;
const MAX_CONSECUTIVE_POLL_ERRORS = 2;

export function GodEyeReportModal({
  isOpen,
  roomId,
  initialResponse,
  audioElement,
  myUserId = null,
  mySeat = null,
  myNickname = null,
  onClose,
  onQuotaUpdated,
  onReportStatusChanged,
}: GodEyeReportModalProps) {
  const [reportState, setReportState] = useState<{
    roomId: string | null;
    data: GodEyeAnalyzeResponse | null;
  }>(() => ({ roomId, data: initialResponse }));
  const [activeIdx, setActiveIdx] = useState(0);
  // Single source of truth for card peel state within one modal-open session (`${highlightId}:${seat}:${cardIndex}`)
  const [revealedCardKeys, setRevealedCardKeys] = useState<Set<string>>(() => new Set());
  const [deepReportTimedOut, setDeepReportTimedOut] = useState(false);
  const [deepReportFailed, setDeepReportFailed] = useState(false);
  const [loadingStepIdx, setLoadingStepIdx] = useState(0);

  // Voice narration playback & text-hash-keyed MP3 Blob preload state (`${roomId}:${highlightId}:${textHash}`)
  const [voiceEnabled, setVoiceEnabled] = useState<boolean>(() => isSoundEnabled());
  const [blobUrls, setBlobUrls] = useState<Record<string, string>>({});
  const [preloadingKeys, setPreloadingKeys] = useState<Set<string>>(() => new Set());
  const [playingAudioKey, setPlayingAudioKey] = useState<string | null>(null);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [autoplayBlockedAudioKey, setAutoplayBlockedAudioKey] = useState<string | null>(null);

  const consecutivePollErrorsRef = useRef(0);
  const revealedCardKeysRef = useRef<Set<string>>(new Set());
  const blobUrlsRef = useRef<Record<string, string>>({});
  const inFlightPreloadRef = useRef<Set<string>>(new Set());
  const preloadAbortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const preloadSessionIdRef = useRef(0);
  const playedAudioKeysRef = useRef<Set<string>>(new Set());
  const playbackTokenRef = useRef(0);
  const activeRoomIdRef = useRef<string | null>(isOpen ? roomId : null);
  const asyncRequestSeqRef = useRef(0);

  // Synchronously track active room so late async responses from a previous match never overwrite state
  activeRoomIdRef.current = isOpen ? roomId : null;

  // Synchronously derive room-matched report during render so Render 1 of Match B
  // NEVER exposes Match A's stale `audio_urls` or `ai_json` to effects.
  const report = useMemo<GodEyeAnalyzeResponse | null>(() => {
    if (!isOpen || !roomId) return null;
    if (reportState.roomId === roomId && reportState.data) {
      const dataRoomId = reportState.data.facts_json?.match_summary?.room_id;
      if (!dataRoomId || dataRoomId === roomId) {
        return reportState.data;
      }
    }
    if (initialResponse) {
      const initRoomId = initialResponse.facts_json?.match_summary?.room_id;
      if (!initRoomId || initRoomId === roomId) {
        return initialResponse;
      }
    }
    return null;
  }, [isOpen, roomId, reportState, initialResponse]);

  const deckColorMode = useMemo(() => loadDeckColorMode(), [isOpen]);

  const resolveAudio = useCallback(
    (): HTMLAudioElement | null => audioElement ?? getSharedGodEyeAudio(),
    [audioElement],
  );

  const stopCurrentPlayback = useCallback(
    (opts?: { clearSource?: boolean }) => {
      playbackTokenRef.current += 1;
      const audio = resolveAudio();
      if (audio) {
        audio.onended = null;
        audio.onerror = null;
        audio.onpause = null;
        stopGodEyeAudio(audio, { clearSource: opts?.clearSource });
      }
      setPlayingAudioKey(null);
      setIsSpeaking(false);
      setIsPaused(false);
      setAutoplayBlockedAudioKey(null);
    },
    [resolveAudio],
  );

  const revokeAllPreloadedBlobs = useCallback(() => {
    preloadSessionIdRef.current += 1;
    for (const controller of preloadAbortControllersRef.current.values()) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors
      }
    }
    preloadAbortControllersRef.current.clear();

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
    setPreloadingKeys(new Set());
  }, []);

  // Ensure audio stops, in-flight requests abort, and Blob URLs are revoked cleanly on unmount
  useEffect(() => {
    return () => {
      asyncRequestSeqRef.current += 1;
      playbackTokenRef.current += 1;
      preloadSessionIdRef.current += 1;
      for (const controller of preloadAbortControllersRef.current.values()) {
        try {
          controller.abort();
        } catch {
          // Ignore abort errors
        }
      }
      preloadAbortControllersRef.current.clear();

      const audio = resolveAudio();
      if (audio) {
        audio.onended = null;
        audio.onerror = null;
        audio.onpause = null;
        stopGodEyeAudio(audio, { clearSource: true });
      }
      for (const url of Object.values(blobUrlsRef.current)) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke errors
        }
      }
      blobUrlsRef.current = {};
      inFlightPreloadRef.current.clear();
    };
  }, [resolveAudio]);

  // Reset modal view, card-peel state, audio state & preloaded blobs whenever opened/closed/changed
  useEffect(() => {
    asyncRequestSeqRef.current += 1;

    if (!isOpen) {
      stopCurrentPlayback({ clearSource: true });
      revokeAllPreloadedBlobs();
      playedAudioKeysRef.current.clear();
      revealedCardKeysRef.current = new Set();
      setRevealedCardKeys(new Set());
      setReportState({ roomId: null, data: null });
      setDeepReportTimedOut(false);
      setDeepReportFailed(false);
      setLoadingStepIdx(0);
      consecutivePollErrorsRef.current = 0;
      return;
    }

    stopCurrentPlayback({ clearSource: true });
    revokeAllPreloadedBlobs();
    playedAudioKeysRef.current.clear();

    setReportState({ roomId, data: initialResponse });
    setActiveIdx(0);
    revealedCardKeysRef.current = new Set();
    setRevealedCardKeys(new Set());
    setDeepReportTimedOut(false);
    setDeepReportFailed(false);
    setLoadingStepIdx(0);
    setVoiceEnabled(isSoundEnabled());
    consecutivePollErrorsRef.current = 0;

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
    asyncRequestSeqRef.current += 1;
    stopCurrentPlayback({ clearSource: true });
    revokeAllPreloadedBlobs();
    onClose();
  }, [stopCurrentPlayback, revokeAllPreloadedBlobs, onClose]);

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
    async (
      targetRoomId: string,
      phase: 'deep_report' | 'audio_only',
    ): Promise<GodEyeAnalyzeResponse | null> => {
      const reqSeq = asyncRequestSeqRef.current;
      try {
        const res = await invokeAnalyzeGodEye(targetRoomId, 'poll');
        // Guard: discard late poll responses if modal closed or switched matches
        if (reqSeq !== asyncRequestSeqRef.current || activeRoomIdRef.current !== targetRoomId) {
          return null;
        }
        if (res.ok && res.status) {
          consecutivePollErrorsRef.current = 0;
          setReportState((prev) => {
            const prevData = prev.roomId === targetRoomId ? prev.data : null;
            return {
              roomId: targetRoomId,
              data: {
                ...prevData,
                ...res,
                access: prevData?.access,
              },
            };
          });
          if (onReportStatusChanged) {
            onReportStatusChanged(targetRoomId, res.status);
          }
          return res;
        }

        if (phase === 'deep_report') {
          consecutivePollErrorsRef.current += 1;
          const isTerminalError =
            res.error === 'UNAUTHORIZED' ||
            res.error === 'FORBIDDEN' ||
            res.error === 'REPORT_NOT_FOUND';
          if (isTerminalError || consecutivePollErrorsRef.current >= MAX_CONSECUTIVE_POLL_ERRORS) {
            // Silent fallback: hide bottom deep report section without showing error banners
            setDeepReportFailed(true);
          }
        }
        return null;
      } catch {
        if (reqSeq !== asyncRequestSeqRef.current || activeRoomIdRef.current !== targetRoomId) {
          return null;
        }
        if (phase === 'deep_report') {
          consecutivePollErrorsRef.current += 1;
          if (consecutivePollErrorsRef.current >= MAX_CONSECUTIVE_POLL_ERRORS) {
            setDeepReportFailed(true);
          }
        }
        return null;
      }
    },
    [onReportStatusChanged],
  );

  const facts = report?.facts_json ?? null;
  const ai = report?.ai_json ?? null;
  const status = report?.status ?? 'generating';
  const audioStatus = report?.audio_status ?? 'unavailable';

  const highlights = Array.isArray(facts?.highlights) ? facts.highlights : [];
  const summaryPlayers = Array.isArray(facts?.match_summary?.players)
    ? facts.match_summary.players
    : [];

  const safeAudioUrls = useMemo<Record<string, string>>(() => {
    const raw = report?.audio_urls;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return raw;
  }, [report?.audio_urls]);

  const reportAiHighlights = useMemo(
    () => (Array.isArray(report?.ai_json?.highlights) ? report.ai_json.highlights : []),
    [report?.ai_json?.highlights],
  );

  const safeActiveIdx = Math.min(Math.max(0, activeIdx), Math.max(0, highlights.length - 1));
  const activeHighlight = highlights[safeActiveIdx] ?? null;
  const activeHighlightId = activeHighlight?.highlight_id ?? null;
  const activeAiHighlight = activeHighlight
    ? reportAiHighlights.find((item) => item.highlight_id === activeHighlight.highlight_id) ?? null
    : null;

  const deepReportViewState = resolveDeepReportViewState({
    status,
    ai,
    hasActiveAiHighlight: Boolean(activeAiHighlight),
    timedOut: deepReportTimedOut,
    failed: deepReportFailed,
  });
  const isDeepReportReady = deepReportViewState === 'ready';
  const isDeepReportLoading = deepReportViewState === 'loading';

  // Phase 1 polling: wait up to 30s for background AI deep report (`status === 'generating'`)
  // On timeout or repeated network/API failure, stop cleanly and hide bottom section silently.
  useEffect(() => {
    if (!isOpen || !roomId || status !== 'generating' || deepReportTimedOut || deepReportFailed) {
      return;
    }

    let cancelled = false;
    const deadlineTimer = window.setTimeout(() => {
      if (cancelled) return;
      setDeepReportTimedOut(true);
    }, DEEP_REPORT_WAIT_TIMEOUT_MS);

    const pollTimer = window.setInterval(() => {
      if (cancelled) return;
      void runPollOnce(roomId, 'deep_report').then((nextRes) => {
        if (cancelled || !nextRes) return;
        if (nextRes.status && nextRes.status !== 'generating') {
          window.clearTimeout(deadlineTimer);
          window.clearInterval(pollTimer);
        }
      });
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(deadlineTimer);
      window.clearInterval(pollTimer);
    };
  }, [isOpen, roomId, status, deepReportTimedOut, deepReportFailed, runPollOnce]);

  // Phase 2 polling: once AI deep report is `ready`, quietly wait for Leda TTS audio URLs if still generating
  useEffect(() => {
    if (
      !isOpen ||
      !roomId ||
      status !== 'ready' ||
      ai?.is_fallback ||
      audioStatus !== 'generating'
    ) {
      return;
    }

    let cancelled = false;
    const audioPollTimer = window.setInterval(() => {
      if (cancelled) return;
      void runPollOnce(roomId, 'audio_only').then((nextRes) => {
        if (cancelled || !nextRes) return;
        if (nextRes.audio_status && nextRes.audio_status !== 'generating') {
          window.clearInterval(audioPollTimer);
          window.clearTimeout(audioDeadlineTimer);
        }
      });
    }, POLL_INTERVAL_MS);

    const audioDeadlineTimer = window.setTimeout(() => {
      cancelled = true;
      window.clearInterval(audioPollTimer);
    }, AUDIO_POLL_TIMEOUT_MS);

    return () => {
      cancelled = true;
      window.clearInterval(audioPollTimer);
      window.clearTimeout(audioDeadlineTimer);
    };
  }, [isOpen, roomId, status, ai?.is_fallback, audioStatus, runPollOnce]);

  // Rotate bottom loading messages every 3.5s while deep report is loading;
  // strictly clears `setInterval` on completion, modal close, or switching hands/matches.
  useEffect(() => {
    setLoadingStepIdx(0);
    if (!isOpen || !isDeepReportLoading) return;

    const intervalId = window.setInterval(() => {
      setLoadingStepIdx((prev) => (prev + 1) % DEEP_REPORT_LOADING_MESSAGES.length);
    }, DEEP_REPORT_LOADING_INTERVAL_MS);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [isOpen, roomId, activeHighlightId, isDeepReportLoading]);

  // Preload signed MP3 URLs ONLY for completed AI deep reports, keyed strictly by `${roomId}:${highlightId}:${textHash}`
  const highlightAudioEntries = useMemo(() => {
    if (!isOpen || !roomId || !isDeepReportReady) return [];
    const out: Array<{ highlightId: string; cacheKey: string; signedUrl: string }> = [];
    for (const aiItem of reportAiHighlights) {
      const hId = aiItem.highlight_id;
      const signedUrl = safeAudioUrls[hId];
      if (!hId || typeof signedUrl !== 'string' || signedUrl.length === 0) continue;
      const textSig = buildHighlightTextSignature(aiItem);
      const cacheKey = makeGodEyeAudioCacheKey(roomId, hId, textSig);
      if (!cacheKey) continue;
      out.push({ highlightId: hId, cacheKey, signedUrl });
    }
    return out;
  }, [isOpen, roomId, isDeepReportReady, reportAiHighlights, safeAudioUrls]);

  useEffect(() => {
    if (!isOpen || !roomId) return;
    const entries = highlightAudioEntries.filter(
      ({ cacheKey }) =>
        !blobUrlsRef.current[cacheKey] && !inFlightPreloadRef.current.has(cacheKey),
    );
    if (entries.length === 0) return;

    const sessionId = preloadSessionIdRef.current;
    const targetRoomId = roomId;

    for (const { cacheKey, signedUrl } of entries) {
      const controller = new AbortController();
      preloadAbortControllersRef.current.set(cacheKey, controller);
      inFlightPreloadRef.current.add(cacheKey);
      setPreloadingKeys((prev) => {
        const next = new Set(prev);
        next.add(cacheKey);
        return next;
      });

      void fetch(signedUrl, { signal: controller.signal })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP_${res.status}`);
          const rawBlob = await res.blob();
          if (
            controller.signal.aborted ||
            preloadSessionIdRef.current !== sessionId ||
            activeRoomIdRef.current !== targetRoomId
          ) {
            return;
          }
          const audioBlob =
            rawBlob.type && rawBlob.type.startsWith('audio/')
              ? rawBlob
              : new Blob([rawBlob], { type: 'audio/mpeg' });
          const objectUrl = URL.createObjectURL(audioBlob);

          if (
            controller.signal.aborted ||
            preloadSessionIdRef.current !== sessionId ||
            activeRoomIdRef.current !== targetRoomId
          ) {
            URL.revokeObjectURL(objectUrl);
            return;
          }

          blobUrlsRef.current[cacheKey] = objectUrl;
          setBlobUrls((prev) => ({ ...prev, [cacheKey]: objectUrl }));
        })
        .catch(() => {
          // Aborted or network failure: direct signed URL remains usable for active text-hash key
        })
        .finally(() => {
          if (preloadAbortControllersRef.current.get(cacheKey) === controller) {
            preloadAbortControllersRef.current.delete(cacheKey);
          }
          inFlightPreloadRef.current.delete(cacheKey);
          if (preloadSessionIdRef.current === sessionId) {
            setPreloadingKeys((prev) => {
              if (!prev.has(cacheKey)) return prev;
              const next = new Set(prev);
              next.delete(cacheKey);
              return next;
            });
          }
        });
    }
  }, [isOpen, roomId, highlightAudioEntries]);

  const playHighlightAudio = useCallback(
    async (
      audioCacheKey: string,
      opts: { isAutoPlay: boolean; overrideSrc?: string | null; fallbackSignedUrl?: string | null },
    ): Promise<boolean> => {
      const src =
        opts.overrideSrc ??
        blobUrlsRef.current[audioCacheKey] ??
        opts.fallbackSignedUrl ??
        null;

      if (!src) return false;
      if (opts.isAutoPlay && playedAudioKeysRef.current.has(audioCacheKey)) {
        return false;
      }

      const audio = resolveAudio();
      if (!audio) return false;

      // Mark immediately so overlapping renders never double-autoplay the same text-hash key
      playedAudioKeysRef.current.add(audioCacheKey);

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
        const fallbackSignedUrl = opts.fallbackSignedUrl ?? null;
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
          setAutoplayBlockedAudioKey(null);
          return true;
        } catch (fallbackErr) {
          if (playbackTokenRef.current !== token) return false;
          setIsSpeaking(false);
          setIsPaused(false);
          setPlayingAudioKey(null);
          if (isAutoPlayBlockedError(fallbackErr)) {
            setAutoplayBlockedAudioKey(audioCacheKey);
          }
          return false;
        }
      };

      audio.onended = () => {
        if (playbackTokenRef.current !== token) return;
        setIsSpeaking(false);
        setIsPaused(false);
        setPlayingAudioKey(null);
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
        const fallbackSignedUrl = opts.fallbackSignedUrl ?? null;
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
        setPlayingAudioKey(null);
      };

      setPlayingAudioKey(audioCacheKey);
      setIsSpeaking(true);
      setIsPaused(false);
      setAutoplayBlockedAudioKey(null);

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
        setPlayingAudioKey(null);
        if (isAutoPlayBlockedError(err)) {
          setAutoplayBlockedAudioKey(audioCacheKey);
        }
        return false;
      }
    },
    [resolveAudio],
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
    if (!audio || !playingAudioKey) return;
    setVoiceEnabled(true);
    setAutoplayBlockedAudioKey(null);
    try {
      await audio.play();
      setIsSpeaking(true);
      setIsPaused(false);
    } catch (err) {
      if (isAutoPlayBlockedError(err)) {
        setAutoplayBlockedAudioKey(playingAudioKey);
      }
    }
  }, [playingAudioKey, resolveAudio]);

  const handleReplayActiveHighlight = useCallback(
    (audioCacheKey: string, signedUrl: string | null) => {
      setVoiceEnabled(true);
      const src = blobUrlsRef.current[audioCacheKey] ?? signedUrl;
      if (!src) return;
      void playHighlightAudio(audioCacheKey, {
        isAutoPlay: false,
        overrideSrc: src,
        fallbackSignedUrl: signedUrl,
      });
    },
    [playHighlightAudio],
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

  // Bind audio lookup STRICTLY to the completed AI deep report text hash (`${roomId}:${highlightId}:${textHash}`)
  const activeTextSignature = isDeepReportReady
    ? buildHighlightTextSignature(activeAiHighlight)
    : '';
  const activeAudioCacheKey = isDeepReportReady
    ? makeGodEyeAudioCacheKey(roomId, activeHighlightId, activeTextSignature)
    : null;
  const activeSignedUrl =
    isDeepReportReady && activeHighlightId && activeAudioCacheKey
      ? safeAudioUrls[activeHighlightId] ?? null
      : null;
  const activeBlobUrl = activeAudioCacheKey ? blobUrls[activeAudioCacheKey] ?? null : null;
  const isPreloadingActive = activeAudioCacheKey ? preloadingKeys.has(activeAudioCacheKey) : false;
  const activeReadyAudioSrc =
    activeBlobUrl ?? (!isPreloadingActive && activeSignedUrl ? activeSignedUrl : null);
  const activeAnyAudioSrc = activeBlobUrl ?? activeSignedUrl;

  const isAudioStillPreparing =
    isDeepReportReady &&
    (audioStatus === 'generating' ||
      (audioStatus === 'ready' && Boolean(activeSignedUrl) && isPreloadingActive));

  // Strict Auto-Play Effect:
  //   - Fires ONLY when the bottom AI deep report is ready and all hidden cards are revealed
  //   - Keyed by completed report text hash (`activeAudioCacheKey`) so it never conflicts with cache/AbortController
  useEffect(() => {
    if (!isOpen || !isDeepReportReady || !activeAudioCacheKey) return;
    const canAutoPlay = shouldAutoPlayHighlightAudio({
      highlightId: activeAudioCacheKey,
      isGeneratingText: !isDeepReportReady,
      unpeeledHiddenCount: activeUnpeeledCount,
      voiceEnabled,
      hasAudioSource: Boolean(activeReadyAudioSrc),
      alreadyPlayedIds: playedAudioKeysRef.current,
    });

    if (canAutoPlay && activeReadyAudioSrc) {
      void playHighlightAudio(activeAudioCacheKey, {
        isAutoPlay: true,
        overrideSrc: activeReadyAudioSrc,
        fallbackSignedUrl: activeSignedUrl,
      });
    }
  }, [
    isOpen,
    isDeepReportReady,
    activeAudioCacheKey,
    activeSignedUrl,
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
    const canPlayNow =
      isDeepReportReady &&
      shouldAutoPlayHighlightAudio({
        highlightId: activeAudioCacheKey,
        isGeneratingText: false,
        unpeeledHiddenCount: 0,
        voiceEnabled,
        hasAudioSource: Boolean(immediateSrc),
        alreadyPlayedIds: playedAudioKeysRef.current,
      });

    if (canPlayNow && activeAudioCacheKey && immediateSrc) {
      // Invoke directly inside pointer/click gesture for maximum iOS Safari reliability
      void playHighlightAudio(activeAudioCacheKey, {
        isAutoPlay: true,
        overrideSrc: immediateSrc,
        fallbackSignedUrl: activeSignedUrl,
      });
    } else if (!voiceEnabled || !isDeepReportReady || audioStatus === 'unavailable') {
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
    const canPlayNow =
      isDeepReportReady &&
      shouldAutoPlayHighlightAudio({
        highlightId: activeAudioCacheKey,
        isGeneratingText: false,
        unpeeledHiddenCount: 0,
        voiceEnabled,
        hasAudioSource: Boolean(immediateSrc),
        alreadyPlayedIds: playedAudioKeysRef.current,
      });

    if (canPlayNow && activeAudioCacheKey && immediateSrc) {
      void playHighlightAudio(activeAudioCacheKey, {
        isAutoPlay: true,
        overrideSrc: immediateSrc,
        fallbackSignedUrl: activeSignedUrl,
      });
    } else if (!voiceEnabled || !isDeepReportReady || audioStatus === 'unavailable') {
      playBadgeUnlock();
    }
  };

  const matchLabel = facts.match_summary.match_type === 'ranked' ? '공식 랭크전' : '친선전';
  const matchFlashSummary = buildInstantMatchFlashSummary(facts, {
    myUserId,
    mySeat,
    myNickname,
  });
  const orderedSummaryPlayers = [...summaryPlayers].sort((a, b) => {
    const ra = a.final_rank ?? 999;
    const rb = b.final_rank ?? 999;
    if (ra !== rb) return ra - rb;
    return a.seat - b.seat;
  });
  const activeCatMeta = activeHighlight ? getGodEyeCategoryMeta(activeHighlight.category_code) : null;
  const isThisSpeaking = Boolean(
    activeAudioCacheKey && playingAudioKey === activeAudioCacheKey && isSpeaking,
  );
  const isThisPaused = Boolean(
    activeAudioCacheKey && playingAudioKey === activeAudioCacheKey && isPaused,
  );
  const isThisAutoplayBlocked = Boolean(
    activeAudioCacheKey && autoplayBlockedAudioKey === activeAudioCacheKey,
  );
  const activeLoadingMessage =
    DEEP_REPORT_LOADING_MESSAGES[loadingStepIdx % DEEP_REPORT_LOADING_MESSAGES.length];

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
          {/* Match Summary Card (Instant & Stable from facts_json — zero flicker, zero fallback banners) */}
          <section className="rounded-2xl bg-gradient-to-br from-indigo-950/65 via-slate-900 to-slate-950 border border-indigo-400/40 p-3.5 space-y-2.5">
            <div className="space-y-1.5">
              <h3 className="text-base sm:text-lg font-black text-amber-300 leading-snug">
                {matchFlashSummary.headline}
              </h3>
              <p className="text-xs sm:text-[13px] text-slate-200 leading-relaxed">
                {matchFlashSummary.oneLiner}
              </p>
            </div>

            {/* Standings List: My-Row Highlight + Mode-Specific `+-Score` (`tabular-nums`, ZERO AI/bot labels) */}
            {orderedSummaryPlayers.length > 0 && (
              <div className="space-y-1.5 pt-2.5 border-t border-white/10">
                {orderedSummaryPlayers.map((p) => {
                  const isMe = matchFlashSummary.mySeat !== null && p.seat === matchFlashSummary.mySeat;
                  const isFirst = p.final_rank === 1;
                  const scoreDelta = formatMatchSummaryScoreDelta(
                    p,
                    facts.match_summary.match_type,
                  );

                  return (
                    <div
                      key={`summary-seat-${p.seat}`}
                      className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl border transition ${
                        isMe
                          ? 'bg-cyan-500/12 border-cyan-400/55 ring-1 ring-cyan-400/20'
                          : isFirst
                            ? 'bg-amber-400/10 border-amber-400/40'
                            : 'bg-slate-900/80 border-slate-800/90'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`inline-flex items-center justify-center gap-0.5 min-w-[2.45rem] px-1.5 py-0.5 rounded-lg text-[10.5px] font-black tabular-nums shrink-0 ${
                            isFirst
                              ? 'bg-amber-400/20 text-amber-200 border border-amber-400/45'
                              : isMe
                                ? 'bg-cyan-400/20 text-cyan-100 border border-cyan-300/45'
                                : 'bg-slate-800/90 text-slate-300 border border-slate-700/80'
                          }`}
                        >
                          {isFirst && <Crown className="w-3 h-3 text-amber-300 shrink-0" />}
                          <span>{p.final_rank ? `${p.final_rank}위` : '-'}</span>
                        </span>

                        <span
                          className={`text-xs font-bold truncate ${
                            isMe
                              ? 'text-cyan-100'
                              : isFirst
                                ? 'text-amber-100'
                                : 'text-slate-200'
                          }`}
                        >
                          {p.nickname}
                        </span>

                        {isMe && (
                          <span className="text-[9.5px] font-black px-1.5 py-0.5 rounded-full bg-cyan-400/20 border border-cyan-300/60 text-cyan-200 leading-none shrink-0">
                            나
                          </span>
                        )}
                      </div>

                      {scoreDelta && (
                        <span
                          className={`inline-flex items-center justify-end min-w-[4.25rem] px-2 py-0.5 rounded-lg border font-mono text-[11px] font-extrabold tabular-nums whitespace-nowrap shrink-0 ${
                            scoreDelta.tone === 'positive'
                              ? 'bg-emerald-500/15 border-emerald-400/45 text-emerald-300'
                              : scoreDelta.tone === 'negative'
                                ? 'bg-rose-500/12 border-rose-400/40 text-rose-300'
                                : 'bg-slate-800/90 border-slate-700 text-slate-300'
                          }`}
                        >
                          {scoreDelta.label}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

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

              {/* Bottom Section: AI God's Eye Deep Commentary & TTS (loading -> ready; silently hidden on final failure/timeout) */}
              {deepReportViewState !== 'hidden' && (
                <div className="rounded-2xl bg-gradient-to-br from-slate-900 via-indigo-950/35 to-slate-950 border border-indigo-400/40 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-black text-indigo-200 flex items-center gap-1.5">
                        <span>🎙️ AI 신의 시선</span>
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

                    {/* Right side: Voice Controls & MVP Reaction (only when deep report is ready) */}
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {isDeepReportReady && !isCommentaryLocked && activeHighlightId && (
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

                          {activeAudioCacheKey && activeAnyAudioSrc && !isThisAutoplayBlocked && (
                            <button
                              type="button"
                              onClick={() =>
                                handleReplayActiveHighlight(activeAudioCacheKey, activeSignedUrl)
                              }
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-slate-800/90 hover:bg-slate-700 border border-slate-600 text-[10px] font-extrabold text-slate-200 active:scale-95 touch-manipulation transition"
                            >
                              <RotateCcw className="w-3 h-3 text-amber-300" />
                              <span>다시 듣기</span>
                            </button>
                          )}
                        </>
                      )}

                      {isDeepReportReady && !isCommentaryLocked && activeAiHighlight && (
                        <span className="animate-lp-pop inline-flex items-center px-2.5 py-0.5 rounded-full bg-gradient-to-r from-amber-400/25 to-fuchsia-500/25 border border-amber-400/60 text-[10.5px] font-black text-amber-200">
                          {formatGodEyeDisplayText(activeAiHighlight.mvp_reaction)}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Quiet 1-Click Fallback Pill ONLY when Browser Autoplay Raises NotAllowedError */}
                  {isDeepReportReady &&
                    !isCommentaryLocked &&
                    activeAudioCacheKey &&
                    isThisAutoplayBlocked &&
                    activeAnyAudioSrc && (
                      <button
                        type="button"
                        onClick={() =>
                          handleReplayActiveHighlight(activeAudioCacheKey, activeSignedUrl)
                        }
                        className="w-full py-2 px-3 rounded-xl bg-gradient-to-r from-cyan-500/20 to-indigo-500/25 hover:from-cyan-500/30 hover:to-indigo-500/35 border border-cyan-400/60 text-xs font-extrabold text-cyan-100 flex items-center justify-center gap-1.5 active:scale-[0.99] touch-manipulation transition"
                      >
                        <Volume2 className="w-4 h-4 text-cyan-300 shrink-0" />
                        <span>🔊 탭해서 심판 음성 듣기</span>
                      </button>
                    )}

                  {isDeepReportLoading ? (
                    <div className="rounded-xl bg-slate-950/65 border border-indigo-400/25 px-3.5 py-4 flex flex-col items-center justify-center gap-2.5 text-center">
                      <div className="inline-flex items-center gap-2 text-cyan-200">
                        <Loader2 className="w-4 h-4 animate-spin text-cyan-300 shrink-0" />
                        <span
                          key={`loading-msg-${loadingStepIdx}`}
                          className="text-xs sm:text-[13px] font-extrabold text-cyan-100 animate-god-eye-loading-fade"
                        >
                          {activeLoadingMessage}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5" aria-hidden="true">
                        {DEEP_REPORT_LOADING_MESSAGES.map((_, idx) => (
                          <span
                            key={`loading-dot-${idx}`}
                            className={`h-1.5 rounded-full transition-all duration-300 ${
                              idx === loadingStepIdx
                                ? 'w-4 bg-cyan-300'
                                : 'w-1.5 bg-slate-700'
                            }`}
                          />
                        ))}
                      </div>
                    </div>
                  ) : isCommentaryLocked ? (
                    <div className="space-y-2">
                      {activeAiHighlight?.spoiler_teaser && (
                        <p className="text-xs font-semibold text-cyan-200/95 leading-relaxed">
                          “{formatGodEyeDisplayText(activeAiHighlight.spoiler_teaser)}”
                        </p>
                      )}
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
                    </div>
                  ) : activeAiHighlight ? (
                    <div className="animate-god-eye-unblur space-y-1.5">
                      <h4 className="text-sm sm:text-[15px] font-black text-amber-200 leading-snug">
                        {formatGodEyeDisplayText(activeAiHighlight.witty_title)}
                      </h4>
                      <p className="text-xs sm:text-[13.5px] text-slate-100 leading-relaxed font-medium">
                        {formatGodEyeDisplayText(activeAiHighlight.commentary)}
                      </p>
                    </div>
                  ) : null}
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
