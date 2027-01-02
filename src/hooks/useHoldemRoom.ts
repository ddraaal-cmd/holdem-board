import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from '@supabase/supabase-js';
import type {
  ActionType,
  ActiveRankedRoomInfo,
  GameMode,
  HandSettlementRecord,
  MyIceHeartStatus,
  MyRankedStanding,
  Player,
  PlayerHoleCards,
  PlayerProfile,
  PromoteLinkedNicknameResult,
  Room,
  RoomPlayerPublicMeta,
  SocialProvider,
  UpdateNicknameResult,
  UserBadge,
  UserBadgeProgress,
} from '../types/game';
import {
  advanceToNextHand,
  applyPlayerAction,
  getBlindInfoFromRoom,
  resolveShowdown,
  startGame,
} from '../lib/pokerEngine';
import { getBotExecutorRank, getHumanizedBotDelayMs } from '../lib/botEngine';
import {
  formatForfeitResultToast,
  isPlayerSpectatingEliminated,
} from '../lib/rankedLp';
import {
  dealNextRunoutStreet,
  executeOnlineServerSettlementDetailed,
  prepareAllInRunoutReveal,
} from '../lib/onlineShowdownService';
import { type JoinRoomExpectedMode } from '../lib/roomAccess';
import {
  addBotToRoom,
  autoStartNextHand,
  commitGameState,
  createGuestNickname,
  createRoom,
  dealCommunityCards,
  dealOnlineHand,
  ensurePlayerProfile,
  equipBadge,
  executeBotTurn,
  fetchActiveRankedRoom,
  fetchHandSettlement,
  fetchMyBadgeProgress,
  fetchMyBadges,
  fetchMyIceHeartStatus,
  fetchMyProfile,
  fetchMyRankedQueueStatus,
  fetchMyRankedStanding,
  fetchRoomPlayerPublicMeta,
  fetchRoomSnapshotByCode,
  fetchRoomSnapshotById,
  fetchServerClockOffsetMs,
  fetchVisibleHoleCards,
  forfeitRankedMatch,
  heartbeatRankedQueue,
  joinRankedQueue,
  joinRoomByCode,
  leaveFinishedFriendlyRoom,
  leaveOnlineRoom,
  leaveRankedQueue,
  leaveWaitingRoom,
  linkSocialIdentity,
  promoteLinkedNickname,
  rejoinRankedRoom,
  removeBotFromRoom,
  returnFriendlyRoomToWaiting,
  setPlayerSitOut,
  signInWithSocialOAuth,
  signOutSocialAccount,
  triggerTurnTimeout,
  updateFriendlyRoomTurnTimer,
  updateNickname,
} from '../lib/roomService';
import {
  type FriendlyTurnTimerSeconds,
  resolveRoomTurnTimerSeconds,
  sanitizeFriendlyTurnTimer,
} from '../lib/turnTimer';
import {
  clearStoredSession,
  loadStoredSession,
  saveLastNickname,
  saveStoredSession,
} from '../lib/storage';
import { isSupabaseConfigured, supabase } from '../lib/supabase';
import {
  clearPendingLinkProvider,
  deriveAuthAccountState,
  extractOAuthCallbackError,
  popPendingLinkProvider,
  stripGuestTag,
} from '../utils/authHelper';

const RUNOUT_STEP_DELAY_MS = 1200;
const FALLBACK_OFFSET_MS = 1400;
const QUEUE_HEARTBEAT_INTERVAL_MS = 2000;

export interface RankedQueueViewState {
  isOpen: boolean;
  activeCount: number;
  waitSeconds: number;
  isSubmitting: boolean;
  isEntering: boolean;
}

async function runOnlineDealingForTransition(
  roomId: string,
  prevRoom: Room | null,
  nextRoom: Room,
): Promise<void> {
  // Never call online dealing RPCs in offline mode
  if (nextRoom.game_mode !== 'online' || nextRoom.status !== 'playing' || nextRoom.hand_number < 1) {
    return;
  }

  const isNewHand =
    !prevRoom || prevRoom.status !== 'playing' || nextRoom.hand_number !== prevRoom.hand_number;

  if (isNewHand) {
    // Deal 2 private hole cards + initialize deck (if blinds caused immediate all-in runout,
    // the runout orchestrator effect handles revealing cards & peeling flop/turn/river step-by-step)
    await dealOnlineHand(roomId);
    return;
  }

  if (nextRoom.street !== prevRoom.street) {
    if (nextRoom.street === 'flop') {
      await dealCommunityCards(roomId, 'flop');
    } else if (nextRoom.street === 'turn') {
      await dealCommunityCards(roomId, 'turn');
    } else if (nextRoom.street === 'river') {
      await dealCommunityCards(roomId, 'river');
    }
    // Note: entering 'showdown' (Scenario A fold_win, Scenario B river showdown, Scenario C all-in runout)
    // is handled cleanly by the idempotent showdown/runout orchestrator effect below.
  }
}

export function useHoldemRoom() {
  const [room, setRoom] = useState<Room | null>(null);
  const [players, setPlayers] = useState<Player[]>([]);
  const [holeCardsByPlayerId, setHoleCardsByPlayerId] = useState<Record<string, PlayerHoleCards>>({});
  const [currentSettlement, setCurrentSettlement] = useState<HandSettlementRecord | null>(null);
  const [settlementLoadedKey, setSettlementLoadedKey] = useState<string | null>(null);
  const [myProfile, setMyProfile] = useState<PlayerProfile | null>(null);
  const [myBadges, setMyBadges] = useState<UserBadge[]>([]);
  const [myBadgeProgress, setMyBadgeProgress] = useState<UserBadgeProgress[]>([]);
  const [myRankedStanding, setMyRankedStanding] = useState<MyRankedStanding | null>(null);
  const [myIceHeartStatus, setMyIceHeartStatus] = useState<MyIceHeartStatus | null>(null);
  const [showIceHeartSuccessToast, setShowIceHeartSuccessToast] = useState(false);
  const [iceHeartToastNonce, setIceHeartToastNonce] = useState(0);
  const [roomPlayerMetaByUserId, setRoomPlayerMetaByUserId] = useState<
    Record<string, RoomPlayerPublicMeta>
  >({});
  const [activeRankedRoom, setActiveRankedRoom] = useState<ActiveRankedRoomInfo | null>(null);
  const [rankedCooldownUntil, setRankedCooldownUntil] = useState<string | null>(null);
  const [rankedQueue, setRankedQueue] = useState<RankedQueueViewState>({
    isOpen: false,
    activeCount: 0,
    waitSeconds: 0,
    isSubmitting: false,
    isEntering: false,
  });
  const [serverClockOffsetMs, setServerClockOffsetMs] = useState<number>(0);
  const [isSettlingOnline, setIsSettlingOnline] = useState(false);
  const [syncTick, setSyncTick] = useState(0);
  const [realtimeReconnectNonce, setRealtimeReconnectNonce] = useState(0);
  const [queueReconnectNonce, setQueueReconnectNonce] = useState(0);
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [authToast, setAuthToast] = useState<string | null>(null);
  const [linkConflict, setLinkConflict] = useState<{ attemptedNickname: string } | null>(null);
  const [existingAccountPrompt, setExistingAccountPrompt] = useState<{
    provider: SocialProvider | null;
  } | null>(null);
  const [isBootstrapping, setIsBootstrapping] = useState(true);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isRealtimeConnected, setIsRealtimeConnected] = useState(false);

  const authState = useMemo(
    () => deriveAuthAccountState(authUser, myProfile),
    [authUser, myProfile],
  );
  const promotedAttemptKeyRef = useRef<string | null>(null);

  const roomRef = useRef<Room | null>(null);
  const playersRef = useRef<Player[]>([]);
  const userIdRef = useRef<string | null>(null);
  const myProfileRef = useRef<PlayerProfile | null>(null);
  const orchestratorStepRef = useRef<string | null>(null);
  const botTurnGuardRef = useRef<string | null>(null);
  const aiTurnTimerRef = useRef<number | null>(null);
  const authToastTimerRef = useRef<number | null>(null);
  const lastBotFoldRef = useRef<{
    roomId: string;
    handNumber: number;
    street: string;
    playerId: string;
    durationMs: number;
  } | null>(null);
  const observedBotTurnRef = useRef<{
    roomId: string;
    handNumber: number;
    street: string;
    playerId: string;
    startedAtMs: number;
  } | null>(null);
  const timeoutGuardKeyRef = useRef<string | null>(null);
  const autoNextHandGuardRef = useRef<string | null>(null);
  const iceHeartRoomIdRef = useRef<string | null>(null);
  const iceHeartLastTriggerKeyRef = useRef<string | null>(null);
  const iceHeartReqSeqRef = useRef<number>(0);
  const iceHeartPrevSnipeByRoomRef = useRef<{ roomId: string | null; count: number | null }>({
    roomId: null,
    count: null,
  });
  const iceHeartToastTimerRef = useRef<number | null>(null);
  const holeLoadedHandRef = useRef<{ handKey: string; hasMyCards: boolean }>({
    handKey: '',
    hasMyCards: false,
  });
  const actionSubmittingRef = useRef(false);
  const enteringMatchedRoomRef = useRef(false);
  const queueCancelledByUserRef = useRef(false);
  const queueNotInQueueStreakRef = useRef(0);
  const queueNicknameRef = useRef<string | null>(null);
  const roomChannelStatusRef = useRef<string>('INIT');
  const queueChannelStatusRef = useRef<string>('INIT');
  roomRef.current = room;
  playersRef.current = players;
  userIdRef.current = userId;
  myProfileRef.current = myProfile;

  const syncByRoomId = useCallback(async (roomId: string) => {
    try {
      const snap = await fetchRoomSnapshotById(roomId);
      if (!snap) {
        clearStoredSession();
        setRoom(null);
        setPlayers([]);
        setHoleCardsByPlayerId({});
        setCurrentSettlement(null);
        setSettlementLoadedKey(null);
        return;
      }
      setRoom(snap.room);
      setPlayers(snap.players);
      setSyncTick((t) => t + 1);
    } catch (err) {
      console.error('Failed to sync room:', err);
    }
  }, []);

  const refreshActiveRankedRoom = useCallback(async () => {
    if (!isSupabaseConfigured || !supabase) return;
    try {
      const info = await fetchActiveRankedRoom();
      setActiveRankedRoom(info.has_active_room ? info : null);
      setRankedCooldownUntil(info.ranked_cooldown_until ?? null);
    } catch {
      // fail silently if migration not yet applied
    }
  }, []);

  const clearScheduledAiTurn = useCallback(() => {
    if (aiTurnTimerRef.current !== null) {
      window.clearTimeout(aiTurnTimerRef.current);
      aiTurnTimerRef.current = null;
    }
  }, []);

  const showTimedToast = useCallback((message: string, durationMs = 5000) => {
    setAuthToast(message);
    if (authToastTimerRef.current !== null) {
      window.clearTimeout(authToastTimerRef.current);
      authToastTimerRef.current = null;
    }
    if (durationMs > 0) {
      authToastTimerRef.current = window.setTimeout(() => {
        setAuthToast(null);
        authToastTimerRef.current = null;
      }, durationMs);
    }
  }, []);

  useEffect(() => {
    return () => {
      clearScheduledAiTurn();
      if (authToastTimerRef.current !== null) {
        window.clearTimeout(authToastTimerRef.current);
        authToastTimerRef.current = null;
      }
    };
  }, [clearScheduledAiTurn]);

  // Keep lobby's active ranked room banner freshly synced whenever user is in Lobby or returns to tab
  useEffect(() => {
    if (room || !userId || !isSupabaseConfigured) return;

    void refreshActiveRankedRoom();

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        void refreshActiveRankedRoom();
      }
    };
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    return () => {
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [room, userId, refreshActiveRankedRoom]);

  const refreshMyProfile = useCallback(async () => {
    const uid = userIdRef.current;
    if (!uid || !isSupabaseConfigured || !supabase) return;
    try {
      const [latest, badges, progress, standing] = await Promise.all([
        fetchMyProfile(uid),
        fetchMyBadges(uid),
        fetchMyBadgeProgress(uid),
        fetchMyRankedStanding(),
      ]);
      if (latest) {
        setMyProfile(latest);
      }
      setMyBadges(badges);
      setMyBadgeProgress(progress);
      setMyRankedStanding(standing);
    } catch {
      // fail silently
    }
  }, []);

  const enterMatchedRankedRoom = useCallback(
    async (matchedRoomId: string) => {
      if (enteringMatchedRoomRef.current) return;
      enteringMatchedRoomRef.current = true;
      setRankedQueue((prev) => (prev.isOpen ? { ...prev, isEntering: true } : prev));

      try {
        const snap = await fetchRoomSnapshotById(matchedRoomId);
        if (!snap) {
          setRankedQueue((prev) => ({
            ...prev,
            isOpen: false,
            isSubmitting: false,
            isEntering: false,
          }));
          await refreshActiveRankedRoom();
          return;
        }

        const currentUid = userIdRef.current;
        const mySeat = currentUid
          ? snap.players.find((p) => !p.is_bot && p.user_id === currentUid)
          : null;
        if (mySeat && mySeat.user_id) {
          saveStoredSession({
            roomCode: snap.room.code,
            nickname: mySeat.nickname,
            userId: mySeat.user_id,
          });
        }

        setRankedQueue({
          isOpen: false,
          activeCount: 0,
          waitSeconds: 0,
          isSubmitting: false,
          isEntering: false,
        });
        setActiveRankedRoom(null);
        setCurrentSettlement(null);
        setSettlementLoadedKey(null);
        setHoleCardsByPlayerId({});
        setRoom(snap.room);
        setPlayers(snap.players);
        setSyncTick((t) => t + 1);

        void fetchServerClockOffsetMs()
          .then((offset) => setServerClockOffsetMs(offset))
          .catch(() => {});

        if (window.location.search) {
          window.history.replaceState({}, '', window.location.pathname);
        }
      } catch (err) {
        console.error('Failed to enter matched ranked room:', err);
        setRankedQueue((prev) => ({ ...prev, isEntering: false }));
        setError('매칭된 랭크 방에 입장하지 못했습니다. 다시 시도해 주세요.');
      } finally {
        enteringMatchedRoomRef.current = false;
      }
    },
    [refreshActiveRankedRoom],
  );

  // Auto-dismiss celebratory auth toast after 6 seconds
  useEffect(() => {
    if (!authToast) return;
    const timer = window.setTimeout(() => setAuthToast(null), 6000);
    return () => window.clearTimeout(timer);
  }, [authToast]);

  // 1-second auto-reconnect + OAuth linkIdentity / signInWithOAuth callback bootstrap
  useEffect(() => {
    let active = true;

    async function loadUserData(targetUser: User | null) {
      if (!active) return;
      setAuthUser(targetUser);
      const currentUid = targetUser?.id ?? null;
      setUserId(currentUid);
      userIdRef.current = currentUid;

      if (!currentUid) {
        setMyProfile(null);
        setMyBadges([]);
        setMyBadgeProgress([]);
        setMyRankedStanding(null);
        setActiveRankedRoom(null);
        return;
      }

      const [existingProfile, badges, progress, standing] = await Promise.all([
        fetchMyProfile(currentUid),
        fetchMyBadges(currentUid),
        fetchMyBadgeProgress(currentUid),
        fetchMyRankedStanding(),
      ]);

      if (!active) return;
      setMyProfile(existingProfile);
      setMyBadges(badges);
      setMyBadgeProgress(progress);
      setMyRankedStanding(standing);
    }

    async function bootstrap() {
      if (!isSupabaseConfigured || !supabase) {
        if (active) setIsBootstrapping(false);
        return;
      }

      try {
        // 1. Inspect OAuth callback URL errors FIRST (e.g. `identity_already_exists` after linkIdentity)
        const oauthErr = extractOAuthCallbackError(window.location.search, window.location.hash);
        if (oauthErr) {
          const pendingProvider = popPendingLinkProvider();
          window.history.replaceState({}, '', window.location.pathname);
          if (active) {
            if (oauthErr.isIdentityAlreadyExists) {
              setExistingAccountPrompt({ provider: pendingProvider });
            } else if (!oauthErr.error.toLowerCase().includes('access_denied')) {
              setError('소셜 계정 연동에 실패했습니다. 다시 시도해 주세요.');
            }
          }
        }

        // 2. Restore session & fetch authoritative Auth user (fresh `is_anonymous` & `identities`)
        const { data: sessionData } = await supabase.auth.getSession();
        let resolvedUser: User | null = sessionData.session?.user ?? null;

        if (resolvedUser) {
          const { data: freshUserData } = await supabase.auth.getUser();
          if (freshUserData.user) {
            resolvedUser = freshUserData.user;
          }
        }

        // Strip transient PKCE ?code= / ?state= query params cleanly after session exchange
        if (window.location.search) {
          const params = new URLSearchParams(window.location.search);
          if (params.has('code') || params.has('state')) {
            params.delete('code');
            params.delete('state');
            const nextQs = params.toString();
            window.history.replaceState(
              {},
              '',
              nextQs ? `${window.location.pathname}?${nextQs}` : window.location.pathname,
            );
          }
        }

        // Sync server clock offset in background for accurate turn countdown
        void fetchServerClockOffsetMs()
          .then((offset) => {
            if (active) setServerClockOffsetMs(offset);
          })
          .catch(() => {});

        await loadUserData(resolvedUser);

        const currentUid = resolvedUser?.id ?? null;
        const stored = loadStoredSession();
        let reconnected = false;
        if (stored && currentUid && stored.userId === currentUid) {
          const snap = await fetchRoomSnapshotByCode(stored.roomCode);
          if (snap && snap.players.some((p) => !p.is_bot && p.user_id === currentUid)) {
            if (active) {
              setRoom(snap.room);
              setPlayers(snap.players);
              reconnected = true;
            }
          } else {
            clearStoredSession();
          }
        }

        // Server-side truth check for active ranked match, early-forfeit cooldown & live queue wait
        if (!reconnected && currentUid) {
          const activeInfo = await fetchActiveRankedRoom();
          if (active) {
            setActiveRankedRoom(activeInfo.has_active_room ? activeInfo : null);
            setRankedCooldownUntil(activeInfo.ranked_cooldown_until ?? null);
          }

          if (active && !activeInfo.has_active_room && !activeInfo.ranked_cooldown_until) {
            try {
              const qStatus = await fetchMyRankedQueueStatus();
              if (!active) return;
              if (qStatus.status === 'matched' && qStatus.matched_room_id) {
                await enterMatchedRankedRoom(qStatus.matched_room_id);
              } else if (qStatus.status === 'waiting') {
                queueCancelledByUserRef.current = false;
                queueNotInQueueStreakRef.current = 0;
                setRankedQueue({
                  isOpen: true,
                  activeCount: qStatus.active_count,
                  waitSeconds: qStatus.wait_seconds,
                  isSubmitting: false,
                  isEntering: false,
                });
              }
            } catch {
              // ignore cleanly if Step 3-10.2 read-only RPC is not yet deployed
            }
          }
        }
      } catch (err) {
        console.error('Bootstrap error:', err);
      } finally {
        if (active) setIsBootstrapping(false);
      }
    }

    bootstrap();

    const authSub = supabase?.auth.onAuthStateChange((event, session) => {
      if (!active) return;
      if (event === 'SIGNED_OUT') {
        void loadUserData(null);
      } else if (
        (event === 'SIGNED_IN' || event === 'USER_UPDATED' || event === 'TOKEN_REFRESHED') &&
        session?.user
      ) {
        setAuthUser(session.user);
        setUserId(session.user.id);
        userIdRef.current = session.user.id;
        if (event === 'SIGNED_IN' || event === 'USER_UPDATED') {
          void loadUserData(session.user);
        }
      }
    });

    return () => {
      active = false;
      authSub?.data.subscription.unsubscribe();
    };
  }, []);

  // Automatic `#tag` removal & permanent pure nickname promotion right after Kakao/Google linkIdentity
  useEffect(() => {
    if (isBootstrapping || !authUser || authState.isGuest || !myProfile || !authState.hasGuestTag) {
      return;
    }

    const attemptKey = `${authUser.id}:${myProfile.nickname}`;
    if (promotedAttemptKeyRef.current === attemptKey) return;
    promotedAttemptKeyRef.current = attemptKey;

    let active = true;
    void promoteLinkedNickname(null)
      .then((res) => {
        if (!active) return;
        clearPendingLinkProvider();

        if (res.status === 'promoted' && res.nickname) {
          if (res.profile) setMyProfile(res.profile);
          saveLastNickname(res.nickname);
          setLinkConflict(null);
          setAuthToast(
            `연동 완료! 이제 '${res.nickname}' 닉네임과 훈장을 평생 소유합니다.`,
          );
          void refreshMyProfile();
        } else if (res.status === 'conflict') {
          setLinkConflict({
            attemptedNickname: res.attempted_nickname || stripGuestTag(myProfile.nickname),
          });
        } else if (res.status === 'already_promoted' && res.profile) {
          setMyProfile(res.profile);
        }
      })
      .catch((err) => {
        console.error('Auto nickname promotion error:', err);
        if (promotedAttemptKeyRef.current === attemptKey) {
          promotedAttemptKeyRef.current = null;
        }
      });

    return () => {
      active = false;
    };
  }, [
    isBootstrapping,
    authUser,
    authState.isGuest,
    authState.hasGuestTag,
    myProfile,
    refreshMyProfile,
  ]);

  // Re-check active ranked room & refresh LP/stats profile whenever user returns to Lobby
  useEffect(() => {
    if (!room && !isBootstrapping && userId) {
      void refreshActiveRankedRoom();
      void refreshMyProfile();
    }
  }, [room, isBootstrapping, userId, refreshActiveRankedRoom, refreshMyProfile]);

  // Immediately refresh LP/stats/badges/tickets as soon as a ranked match finishes & settles
  useEffect(() => {
    if (room?.status === 'finished' && room.is_ranked && userId) {
      void refreshMyProfile();
    }
  }, [room?.status, room?.is_ranked, room?.lp_settled, userId, refreshMyProfile]);

  // Online mode only: fetch seated human players' TierEmblem & equipped badge public metadata
  const humanUserIdsKey = players
    .filter((p) => !p.is_bot && typeof p.user_id === 'string' && p.user_id.length > 0)
    .map((p) => p.user_id as string)
    .sort()
    .join(',');

  useEffect(() => {
    let active = true;
    if (!room || room.game_mode !== 'online' || !humanUserIdsKey || !isSupabaseConfigured) {
      setRoomPlayerMetaByUserId({});
      return;
    }

    const ids = humanUserIdsKey.split(',').filter(Boolean);
    void fetchRoomPlayerPublicMeta(ids)
      .then((meta) => {
        if (active) setRoomPlayerMetaByUserId(meta);
      })
      .catch(() => {
        // fail silently if Step 3-5 migration not yet applied
      });

    return () => {
      active = false;
    };
  }, [room?.id, room?.game_mode, room?.status, humanUserIdsKey, myProfile?.equipped_badge_id]);

  // Realtime subscription + visibilitychange/online recovery & forced re-subscribe
  useEffect(() => {
    const client = supabase;
    if (!room?.id || !client) return;
    const roomId = room.id;
    roomChannelStatusRef.current = 'SUBSCRIBING';

    const channel = client
      .channel(`holdem-room-${roomId}-${realtimeReconnectNonce}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'rooms', filter: `id=eq.${roomId}` },
        () => {
          void syncByRoomId(roomId);
        },
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'players', filter: `room_id=eq.${roomId}` },
        () => {
          void syncByRoomId(roomId);
        },
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'hand_settlements', filter: `room_id=eq.${roomId}` },
        () => {
          void syncByRoomId(roomId);
        },
      )
      .subscribe((status) => {
        roomChannelStatusRef.current = status;
        setIsRealtimeConnected(status === 'SUBSCRIBED');
        if (status === 'SUBSCRIBED') {
          void syncByRoomId(roomId);
        }
      });

    const recoverConnection = () => {
      void syncByRoomId(roomId);
      void fetchServerClockOffsetMs()
        .then((offset) => setServerClockOffsetMs(offset))
        .catch(() => {});

      const rawState = (channel as { state?: string }).state;
      if (roomChannelStatusRef.current !== 'SUBSCRIBED' || (rawState && rawState !== 'joined')) {
        setRealtimeReconnectNonce((n) => n + 1);
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        recoverConnection();
      }
    };

    const handleOnline = () => {
      recoverConnection();
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
      roomChannelStatusRef.current = 'CLOSED';
      void client.removeChannel(channel);
      setIsRealtimeConnected(false);
    };
  }, [room?.id, realtimeReconnectNonce, syncByRoomId]);

  // Ranked Queue: 5s heartbeat + own-row Realtime detection + background return wakeup
  useEffect(() => {
    const client = supabase;
    if (!rankedQueue.isOpen || !userId || !client) return;

    let active = true;
    queueChannelStatusRef.current = 'SUBSCRIBING';

    const runHeartbeat = async () => {
      try {
        const res = await heartbeatRankedQueue();
        if (!active) return;

        if (res.status === 'matched' && res.matched_room_id) {
          queueNotInQueueStreakRef.current = 0;
          await enterMatchedRankedRoom(res.matched_room_id);
          return;
        }

        // Explicit server blocking reasons -> close queue and show exact reason
        if (
          (res.status === 'FORFEIT_COOLDOWN' || res.error === 'FORFEIT_COOLDOWN') &&
          res.cooldown_until
        ) {
          setRankedCooldownUntil(res.cooldown_until);
          setRankedQueue({
            isOpen: false,
            activeCount: 0,
            waitSeconds: 0,
            isSubmitting: false,
            isEntering: false,
          });
          setError('반복 조기 기권으로 인해 공식 랭크전 이용이 일시 제한되어 있습니다.');
          return;
        }

        if (res.status === 'ACTIVE_RANKED_ROOM' && res.room_id) {
          setActiveRankedRoom({
            has_active_room: true,
            room_id: res.room_id,
            room_code: res.room_code ?? null,
            alive_count: res.alive_count,
            current_expected_rank: res.current_expected_rank ?? null,
          });
          setRankedQueue({
            isOpen: false,
            activeCount: 0,
            waitSeconds: 0,
            isSubmitting: false,
            isEntering: false,
          });
          setError(
            '진행 중인 랭크 게임이 있어 새 매칭을 시작할 수 없습니다. 게임으로 복귀하거나 기권해 주세요.',
          );
          return;
        }

        if (res.status === 'not_in_queue') {
          if (queueCancelledByUserRef.current) {
            setRankedQueue({
              isOpen: false,
              activeCount: 0,
              waitSeconds: 0,
              isSubmitting: false,
              isEntering: false,
            });
            return;
          }

          // Never auto-cancel blindly on a transient `not_in_queue`:
          // 1) First check whether a room was just created or a cooldown took effect
          const activeInfo = await fetchActiveRankedRoom();
          if (!active) return;

          if (activeInfo.has_active_room && activeInfo.room_id) {
            queueNotInQueueStreakRef.current = 0;
            await enterMatchedRankedRoom(activeInfo.room_id);
            return;
          }

          if (activeInfo.ranked_cooldown_until) {
            setRankedCooldownUntil(activeInfo.ranked_cooldown_until);
            setRankedQueue({
              isOpen: false,
              activeCount: 0,
              waitSeconds: 0,
              isSubmitting: false,
              isEntering: false,
            });
            setError('반복 조기 기권으로 인해 공식 랭크전 이용이 일시 제한되어 있습니다.');
            return;
          }

          queueNotInQueueStreakRef.current += 1;

          // 2) On first transient miss (e.g. background-tab wake race), silently re-sync once
          const recoverNick = (queueNicknameRef.current ?? myProfileRef.current?.nickname ?? '').trim();
          if (queueNotInQueueStreakRef.current === 1 && recoverNick && !queueCancelledByUserRef.current) {
            try {
              const rejoin = await joinRankedQueue(recoverNick);
              if (!active) return;
              if (rejoin.status === 'matched' && rejoin.matched_room_id) {
                queueNotInQueueStreakRef.current = 0;
                await enterMatchedRankedRoom(rejoin.matched_room_id);
                return;
              }
              if (rejoin.status === 'waiting') {
                queueNotInQueueStreakRef.current = 0;
                setRankedQueue((prev) => ({
                  ...prev,
                  activeCount: rejoin.active_count,
                  waitSeconds: Math.max(prev.waitSeconds, rejoin.wait_seconds),
                }));
                return;
              }
            } catch (recoverErr) {
              console.warn('Ranked queue transient re-sync failed, will retry:', recoverErr);
            }
          }

          // 3) Only close after 3 consecutive confirmed `not_in_queue` misses
          if (queueNotInQueueStreakRef.current >= 3) {
            queueNotInQueueStreakRef.current = 0;
            setRankedQueue({
              isOpen: false,
              activeCount: 0,
              waitSeconds: 0,
              isSubmitting: false,
              isEntering: false,
            });
            await refreshActiveRankedRoom();
          }
          return;
        }

        queueNotInQueueStreakRef.current = 0;
        setRankedQueue((prev) => ({
          ...prev,
          activeCount: res.active_count,
          waitSeconds: res.wait_seconds,
        }));
      } catch (err) {
        // Keep waiting/polling on transient network or lock errors — never auto-cancel
        console.warn('Ranked queue heartbeat transient error (continuing poll):', err);
      }
    };

    const heartbeatTimer = window.setInterval(() => {
      void runHeartbeat();
    }, QUEUE_HEARTBEAT_INTERVAL_MS);

    const waitTicker = window.setInterval(() => {
      setRankedQueue((prev) =>
        prev.isOpen ? { ...prev, waitSeconds: prev.waitSeconds + 1 } : prev,
      );
    }, 1000);

    const queueChannel = client
      .channel(`holdem-ranked-queue-${userId}-${queueReconnectNonce}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'ranked_queue', filter: `user_id=eq.${userId}` },
        (payload) => {
          const row = payload.new as { status?: string; matched_room_id?: string | null } | null;
          if (row?.status === 'matched' && row.matched_room_id) {
            void enterMatchedRankedRoom(row.matched_room_id);
          }
        },
      )
      .subscribe((status) => {
        queueChannelStatusRef.current = status;
      });

    const handleQueueWakeup = () => {
      void runHeartbeat();
      const rawState = (queueChannel as { state?: string }).state;
      if (queueChannelStatusRef.current !== 'SUBSCRIBED' || (rawState && rawState !== 'joined')) {
        setQueueReconnectNonce((n) => n + 1);
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        handleQueueWakeup();
      }
    };

    const handleOnline = () => {
      handleQueueWakeup();
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);

    return () => {
      active = false;
      window.clearInterval(heartbeatTimer);
      window.clearInterval(waitTicker);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
      queueChannelStatusRef.current = 'CLOSED';
      void client.removeChannel(queueChannel);
    };
  }, [
    rankedQueue.isOpen,
    userId,
    queueReconnectNonce,
    enterMatchedRankedRoom,
    refreshActiveRankedRoom,
  ]);

  // Immediately wipe local hole card & settlement state the instant room or hand_number changes
  // (prevents previous hand's revealed bot/opponent cards from lingering even for 1 frame)
  useEffect(() => {
    setHoleCardsByPlayerId({});
    setCurrentSettlement(null);
    setSettlementLoadedKey(null);
    holeLoadedHandRef.current = { handKey: '', hasMyCards: false };
  }, [room?.id, room?.hand_number]);

  // Online mode only: fetch current-hand visible hole cards (strictly via RLS + hand_number)
  // and current hand settlement, avoiding redundant mid-hand polls once own 2 cards are loaded
  useEffect(() => {
    let active = true;

    async function loadOnlineHandData() {
      if (!room || room.game_mode !== 'online' || room.hand_number < 1 || room.status === 'waiting') {
        if (active) {
          setHoleCardsByPlayerId({});
          setCurrentSettlement(null);
          setSettlementLoadedKey(null);
          holeLoadedHandRef.current = { handKey: '', hasMyCards: false };
        }
        return;
      }

      const targetRoomId = room.id;
      const targetHandNumber = room.hand_number;
      const handKey = `${targetRoomId}:${targetHandNumber}`;
      const isShowdownOrFinished = room.street === 'showdown' || room.status === 'finished';

      // During active preflop/flop/turn/river betting, once own 2 cards are loaded,
      // no other cards can become visible until showdown — skip redundant polls
      if (
        !isShowdownOrFinished &&
        holeLoadedHandRef.current.handKey === handKey &&
        holeLoadedHandRef.current.hasMyCards
      ) {
        return;
      }

      try {
        const [holeRows, settlementRow] = await Promise.all([
          fetchVisibleHoleCards(targetRoomId, targetHandNumber),
          isShowdownOrFinished
            ? fetchHandSettlement(targetRoomId, targetHandNumber)
            : Promise.resolve(null),
        ]);

        if (!active) return;

        // Discard stale async response if room/hand advanced while in-flight
        const latestRoom = roomRef.current;
        if (
          !latestRoom ||
          latestRoom.id !== targetRoomId ||
          latestRoom.hand_number !== targetHandNumber
        ) {
          return;
        }

        const currentUid = userIdRef.current;
        const mapped: Record<string, PlayerHoleCards> = {};
        let hasMyCards = false;
        for (const row of holeRows) {
          if (row.room_id !== targetRoomId || row.hand_number !== targetHandNumber) {
            continue;
          }
          // Defense-in-depth on client: never accept unrevealed cards belonging to another player/bot
          const isOwnCard = Boolean(currentUid && row.user_id === currentUid);
          if (!isOwnCard && !row.is_revealed) {
            continue;
          }
          mapped[row.player_id] = row;
          if (isOwnCard && Array.isArray(row.cards) && row.cards.length === 2) {
            hasMyCards = true;
          }
        }

        holeLoadedHandRef.current = { handKey, hasMyCards };
        setHoleCardsByPlayerId(mapped);
        if (isShowdownOrFinished) {
          setCurrentSettlement(settlementRow);
          setSettlementLoadedKey(handKey);
        } else {
          setCurrentSettlement(null);
          setSettlementLoadedKey(null);
        }
      } catch (err) {
        console.error('Failed to fetch online hand data:', err);
      }
    }

    void loadOnlineHandData();
    return () => {
      active = false;
    };
  }, [
    room?.id,
    room?.game_mode,
    room?.status,
    room?.hand_number,
    room?.street,
    room?.updated_at,
    syncTick,
  ]);

  // Independent 4.5s celebration banner timer: never cancelled by hand transitions,
  // `is_armed` changes, or match-end modal switches (cleared only on full unmount).
  const triggerIceHeartSuccessToast = useCallback(() => {
    setIceHeartToastNonce((n) => n + 1);
    setShowIceHeartSuccessToast(true);
    if (iceHeartToastTimerRef.current !== null) {
      window.clearTimeout(iceHeartToastTimerRef.current);
    }
    iceHeartToastTimerRef.current = window.setTimeout(() => {
      setShowIceHeartSuccessToast(false);
      iceHeartToastTimerRef.current = null;
    }, 4500);
  }, []);

  useEffect(() => {
    return () => {
      if (iceHeartToastTimerRef.current !== null) {
        window.clearTimeout(iceHeartToastTimerRef.current);
        iceHeartToastTimerRef.current = null;
      }
    };
  }, []);

  const refreshMyIceHeartStatus = useCallback(
    async (targetRoomId: string, settledFallbackStatus?: MyIceHeartStatus | null) => {
      const reqSeq = ++iceHeartReqSeqRef.current;
      try {
        const rpcStatus = await fetchMyIceHeartStatus(targetRoomId);
        // Only drop response if a newer request has already superseded this one or room changed
        if (iceHeartReqSeqRef.current !== reqSeq) return;

        const latestRoom = roomRef.current;
        if (
          !latestRoom ||
          latestRoom.id !== targetRoomId ||
          latestRoom.game_mode !== 'online' ||
          !latestRoom.is_ranked
        ) {
          return;
        }

        // Merge authoritative `settle-hand` snapshot when provided so that even on a
        // match-finishing hand (where `settle_ranked_room_lp` already purged `room_match_stats`
        // before Realtime updates `roomRef.current.status` to `'finished'`), `ice_heart_snipe_count`
        // increase is never dropped and the 3.5s Portal toast always fires!
        const mergedSnipeCount = settledFallbackStatus
          ? Math.max(rpcStatus.ice_heart_snipe_count, settledFallbackStatus.ice_heart_snipe_count)
          : rpcStatus.ice_heart_snipe_count;

        const resolvedStatus: MyIceHeartStatus = settledFallbackStatus
          ? {
              consecutive_preflop_folds:
                rpcStatus.consecutive_preflop_folds > 0
                  ? rpcStatus.consecutive_preflop_folds
                  : settledFallbackStatus.consecutive_preflop_folds,
              ice_heart_snipe_count: mergedSnipeCount,
              is_armed:
                mergedSnipeCount === 0 &&
                latestRoom.status === 'playing' &&
                (rpcStatus.is_armed || settledFallbackStatus.is_armed),
            }
          : rpcStatus;

        console.log('[IceHeart] status:', resolvedStatus);

        const prevTracked = iceHeartPrevSnipeByRoomRef.current;
        if (
          prevTracked.roomId === targetRoomId &&
          prevTracked.count !== null &&
          resolvedStatus.ice_heart_snipe_count > prevTracked.count
        ) {
          triggerIceHeartSuccessToast();
        }

        iceHeartPrevSnipeByRoomRef.current = {
          roomId: targetRoomId,
          count: resolvedStatus.ice_heart_snipe_count,
        };

        if (latestRoom.status === 'playing') {
          setMyIceHeartStatus((prev) => {
            if (
              prev &&
              prev.consecutive_preflop_folds === resolvedStatus.consecutive_preflop_folds &&
              prev.ice_heart_snipe_count === resolvedStatus.ice_heart_snipe_count &&
              prev.is_armed === resolvedStatus.is_armed
            ) {
              return prev;
            }
            return resolvedStatus;
          });
        } else {
          setMyIceHeartStatus(null);
        }
      } catch (err) {
        console.error('Failed to fetch personal Ice Heart status:', err);
      }
    },
    [triggerIceHeartSuccessToast],
  );

  // Fires cleanly once per settled hand (as soon as pot zeroes at showdown OR settlement row loads),
  // WITHOUT depending on noisy Realtime `syncTick` updates that previously cancelled in-flight RPCs.
  const iceHeartSettledHandKey =
    room &&
    room.game_mode === 'online' &&
    room.is_ranked === true &&
    room.status === 'playing' &&
    room.hand_number >= 1 &&
    ((currentSettlement &&
      currentSettlement.room_id === room.id &&
      currentSettlement.hand_number === room.hand_number) ||
      (room.street === 'showdown' && room.pot === 0))
      ? `${room.id}:${room.hand_number}:settled`
      : null;

  // Reset per-room Ice Heart baseline ONLY when switching rooms or returning to lobby
  // (NEVER clears an active 3.5s Portal toast when `room.status` turns `'finished'`!).
  useEffect(() => {
    const currentRoomId = room?.id ?? null;
    if (!currentRoomId || !room?.is_ranked || room.game_mode !== 'online') {
      iceHeartRoomIdRef.current = null;
      iceHeartLastTriggerKeyRef.current = null;
      iceHeartPrevSnipeByRoomRef.current = { roomId: null, count: null };
      setMyIceHeartStatus(null);
      return;
    }

    if (iceHeartRoomIdRef.current !== currentRoomId) {
      iceHeartRoomIdRef.current = currentRoomId;
      iceHeartLastTriggerKeyRef.current = null;
      iceHeartPrevSnipeByRoomRef.current = { roomId: currentRoomId, count: null };
      setMyIceHeartStatus(null);
    }
  }, [room?.id, room?.game_mode, room?.is_ranked]);

  // Official Ranked ONLY: sync personal Ice Heart sniper status via Zero-Trust RPC
  // on table mount / reconnect, immediately after each hand settlement completes, and on hand advance.
  // Never clears mid-hand so BB Walk preserves `❄️ 저격 장전` without flickering.
  useEffect(() => {
    const isOfficialRankedPlaying = Boolean(
      room &&
        userId &&
        room.game_mode === 'online' &&
        room.is_ranked === true &&
        room.status === 'playing',
    );

    if (!isOfficialRankedPlaying || !room) {
      if (room?.status === 'finished') {
        setMyIceHeartStatus(null);
      }
      return;
    }

    const targetRoomId = room.id;
    const triggerKey = iceHeartSettledHandKey ?? `${targetRoomId}:${room.hand_number}:active`;
    if (iceHeartLastTriggerKeyRef.current === triggerKey) {
      return;
    }
    iceHeartLastTriggerKeyRef.current = triggerKey;

    void refreshMyIceHeartStatus(targetRoomId);
  }, [
    room?.id,
    room?.game_mode,
    room?.is_ranked,
    room?.status,
    room?.hand_number,
    iceHeartSettledHandKey,
    userId,
    refreshMyIceHeartStatus,
  ]);

  const isHost = Boolean(room && userId && room.host_user_id === userId);
  const botExecutorRank = getBotExecutorRank(players, userId);
  const isPrimaryOrchestrator = isHost || botExecutorRank === 0;

  // Online mode only: Scenarios A (fold_win), B (river showdown), C (1.2s all-in runout) orchestrator
  useEffect(() => {
    if (!room || room.game_mode !== 'online') return;
    if (room.status !== 'playing' || room.street !== 'showdown' || room.hand_number < 1) return;

    const handKey = `${room.id}:${room.hand_number}`;
    // Wait until settlement state for this hand has been fetched at least once
    if (settlementLoadedKey !== handKey) return;
    // Already settled (or pot already cleared)
    if (currentSettlement !== null || room.pot <= 0) return;

    const contenders = players.filter((p) => !p.is_eliminated && !p.is_folded);
    if (contenders.length === 0) return;

    const communityCount = (room.community_cards ?? []).length;

    // Scenario A: Fold-win (exactly 1 survivor -> settle immediately WITHOUT revealing any hole cards)
    if (contenders.length === 1) {
      const stepKey = `${handKey}:fold_win`;
      if (orchestratorStepRef.current === stepKey) return;

      const delay = isPrimaryOrchestrator ? 120 : FALLBACK_OFFSET_MS;
      const timer = window.setTimeout(() => {
        const latestRoom = roomRef.current;
        if (!latestRoom || latestRoom.hand_number !== room.hand_number || latestRoom.pot <= 0) {
          return;
        }
        orchestratorStepRef.current = stepKey;
        setIsSettlingOnline(true);

        void executeOnlineServerSettlementDetailed(latestRoom)
          .then((res) => {
            if (latestRoom.is_ranked) {
              iceHeartLastTriggerKeyRef.current = `${latestRoom.id}:${latestRoom.hand_number}:settled`;
              void refreshMyIceHeartStatus(latestRoom.id, res.myIceHeartStatus);
            }
          })
          .catch((err) => {
            console.error('Fold-win Edge settlement error:', err);
            const msg = err instanceof Error ? err.message : '폴드 정산 중 오류가 발생했습니다.';
            // Suppress transient race banner when another client already settled
            if (!msg.includes('동기화')) {
              setError(msg);
            }
          })
          .finally(() => {
            setIsSettlingOnline(false);
            if (orchestratorStepRef.current === stepKey) {
              orchestratorStepRef.current = null;
            }
            void syncByRoomId(latestRoom.id);
          });
      }, delay);

      return () => window.clearTimeout(timer);
    }

    // Scenario C: All-In Runout (2+ contenders, < 5 community cards)
    if (communityCount < 5) {
      const allContendersRevealed = contenders.every(
        (c) => holeCardsByPlayerId[c.id]?.is_revealed === true,
      );

      if (!allContendersRevealed) {
        // Step C1: Reveal surviving contenders' hole cards FIRST before peeling board cards
        const stepKey = `${handKey}:runout_reveal`;
        if (orchestratorStepRef.current === stepKey) return;

        const delay = isPrimaryOrchestrator ? 100 : 1000;
        const timer = window.setTimeout(() => {
          const latestRoom = roomRef.current;
          if (!latestRoom || latestRoom.hand_number !== room.hand_number) return;
          orchestratorStepRef.current = stepKey;

          void prepareAllInRunoutReveal(latestRoom)
            .catch((err) => {
              console.error('Runout card reveal error:', err);
            })
            .finally(() => {
              if (orchestratorStepRef.current === stepKey) {
                orchestratorStepRef.current = null;
              }
              void syncByRoomId(latestRoom.id);
            });
        }, delay);

        return () => window.clearTimeout(timer);
      }

      // Step C2: Peel next community street (0->3 flop, 3->4 turn, 4->5 river) every ~1.2s
      const stepKey = `${handKey}:runout_deal:${communityCount}`;
      if (orchestratorStepRef.current === stepKey) return;

      const delay = isPrimaryOrchestrator
        ? RUNOUT_STEP_DELAY_MS
        : RUNOUT_STEP_DELAY_MS + FALLBACK_OFFSET_MS;
      const timer = window.setTimeout(() => {
        const latestRoom = roomRef.current;
        if (!latestRoom || latestRoom.hand_number !== room.hand_number) return;
        if ((latestRoom.community_cards ?? []).length !== communityCount) return;

        orchestratorStepRef.current = stepKey;
        void dealNextRunoutStreet(latestRoom)
          .catch((err) => {
            console.error('Runout street deal error:', err);
          })
          .finally(() => {
            if (orchestratorStepRef.current === stepKey) {
              orchestratorStepRef.current = null;
            }
            void syncByRoomId(latestRoom.id);
          });
      }, delay);

      return () => window.clearTimeout(timer);
    }

    // Scenario B: 2+ contenders and all 5 community cards open -> reveal + evaluate + atomic settle
    const stepKey = `${handKey}:showdown_settle`;
    if (orchestratorStepRef.current === stepKey) return;

    const delay = isPrimaryOrchestrator ? 350 : 350 + FALLBACK_OFFSET_MS;
    const timer = window.setTimeout(() => {
      const latestRoom = roomRef.current;
      if (!latestRoom || latestRoom.hand_number !== room.hand_number || latestRoom.pot <= 0) {
        return;
      }

      orchestratorStepRef.current = stepKey;
      setIsSettlingOnline(true);

      void executeOnlineServerSettlementDetailed(latestRoom)
        .then((res) => {
          if (latestRoom.is_ranked) {
            iceHeartLastTriggerKeyRef.current = `${latestRoom.id}:${latestRoom.hand_number}:settled`;
            void refreshMyIceHeartStatus(latestRoom.id, res.myIceHeartStatus);
          }
        })
        .catch((err) => {
          console.error('Showdown Edge settlement error:', err);
          const msg = err instanceof Error ? err.message : '쇼다운 정산 중 오류가 발생했습니다.';
          if (!msg.includes('동기화')) {
            setError(msg);
          }
        })
        .finally(() => {
          setIsSettlingOnline(false);
          if (orchestratorStepRef.current === stepKey) {
            orchestratorStepRef.current = null;
          }
          void syncByRoomId(latestRoom.id);
        });
    }, delay);

    return () => window.clearTimeout(timer);
  }, [
    room,
    players,
    holeCardsByPlayerId,
    currentSettlement,
    settlementLoadedKey,
    isPrimaryOrchestrator,
    syncByRoomId,
    refreshMyIceHeartStatus,
  ]);

  // Observe AI turn transitions across ALL clients so anti-chain fast-fold works even under Failover
  useEffect(() => {
    if (!room || room.game_mode !== 'online' || room.status !== 'playing') {
      observedBotTurnRef.current = null;
      return;
    }

    const prevObs = observedBotTurnRef.current;
    const activeSeatPlayer =
      room.street !== 'showdown' && room.current_turn_seat !== null
        ? players.find((p) => p.seat_index === room.current_turn_seat) ?? null
        : null;

    if (
      prevObs &&
      prevObs.roomId === room.id &&
      prevObs.handNumber === room.hand_number &&
      prevObs.street === room.street &&
      prevObs.playerId !== activeSeatPlayer?.id
    ) {
      const prevBot = players.find((p) => p.id === prevObs.playerId);
      if (prevBot?.is_bot && prevBot.is_folded) {
        const observedDurationMs = Math.max(0, Date.now() - prevObs.startedAtMs);
        if (lastBotFoldRef.current?.playerId !== prevBot.id) {
          lastBotFoldRef.current = {
            roomId: room.id,
            handNumber: room.hand_number,
            street: room.street,
            playerId: prevBot.id,
            durationMs: observedDurationMs,
          };
        }
      }
    }

    if (activeSeatPlayer?.is_bot && !activeSeatPlayer.is_eliminated && !activeSeatPlayer.is_folded) {
      if (
        !prevObs ||
        prevObs.roomId !== room.id ||
        prevObs.handNumber !== room.hand_number ||
        prevObs.street !== room.street ||
        prevObs.playerId !== activeSeatPlayer.id
      ) {
        observedBotTurnRef.current = {
          roomId: room.id,
          handNumber: room.hand_number,
          street: room.street,
          playerId: activeSeatPlayer.id,
          startedAtMs: Date.now(),
        };
      }
    } else {
      observedBotTurnRef.current = null;
      // Human turn or showdown breaks any consecutive AI fast-fold streak
      if (activeSeatPlayer && !activeSeatPlayer.is_bot) {
        lastBotFoldRef.current = null;
      }
    }
  }, [
    room?.id,
    room?.game_mode,
    room?.status,
    room?.hand_number,
    room?.street,
    room?.current_turn_seat,
    room?.version,
    players,
  ]);

  // Online Rooms (Official Ranked AI Backfill + Friendly Practice Bots):
  // Humanized per-street thinking delay + anti-chain fast-fold + deterministic active-human Failover
  // Immediately clears any scheduled AI timer whenever room transitions to `finished` (0 ghost requests!).
  useEffect(() => {
    clearScheduledAiTurn();

    if (!room || room.game_mode !== 'online') return;
    if (room.status !== 'playing' || room.street === 'showdown' || room.current_turn_seat === null) {
      return;
    }
    if (botExecutorRank < 0) return;

    const activeBot = players.find(
      (p) =>
        p.seat_index === room.current_turn_seat &&
        p.is_bot &&
        !p.is_eliminated &&
        !p.is_folded &&
        !p.is_all_in,
    );

    if (!activeBot) return;

    const guardKey = `${room.id}:${room.hand_number}:${room.street}:${room.version}:${activeBot.id}`;
    if (botTurnGuardRef.current === guardKey) return;

    const bigBlind = getBlindInfoFromRoom(room).bb;
    const facingBet = Math.max(0, room.current_bet - activeBot.current_bet);
    const hasAllInOpponent = players.some(
      (p) => p.id !== activeBot.id && !p.is_eliminated && !p.is_folded && p.is_all_in,
    );
    const hasPreflopRaise =
      room.street === 'preflop' && (room.current_bet > bigBlind || hasAllInOpponent);
    const remainingTurnMs = room.turn_deadline_at
      ? new Date(room.turn_deadline_at).getTime() - (Date.now() + serverClockOffsetMs)
      : undefined;

    const lastFold = lastBotFoldRef.current;
    const previousBotFastFoldMs =
      lastFold &&
      lastFold.roomId === room.id &&
      lastFold.handNumber === room.hand_number &&
      lastFold.street === room.street &&
      lastFold.playerId !== activeBot.id
        ? lastFold.durationMs
        : null;

    const delayMs = getHumanizedBotDelayMs({
      street: room.street,
      facingBet,
      actorChips: activeBot.chips,
      pot: room.pot,
      hasPreflopRaise,
      executorRank: botExecutorRank,
      hasAllInOpponent,
      previousBotFastFoldMs,
      remainingTurnMs,
    });

    const scheduledAtMs = Date.now();
    aiTurnTimerRef.current = window.setTimeout(() => {
      aiTurnTimerRef.current = null;
      const latestRoom = roomRef.current;
      if (
        !latestRoom ||
        latestRoom.id !== room.id ||
        latestRoom.status !== 'playing' ||
        latestRoom.street !== room.street ||
        latestRoom.hand_number !== room.hand_number ||
        latestRoom.version !== room.version ||
        latestRoom.current_turn_seat !== activeBot.seat_index
      ) {
        return;
      }

      botTurnGuardRef.current = guardKey;
      void executeBotTurn(
        latestRoom.id,
        activeBot.id,
        latestRoom.hand_number,
        latestRoom.street,
        latestRoom.version,
      )
        .then((res) => {
          if (res.preflop_allin_log) {
            console.info(res.preflop_allin_log);
          }
          if (res.status === 'ACTED') {
            if (res.action === 'fold') {
              lastBotFoldRef.current = {
                roomId: latestRoom.id,
                handNumber: latestRoom.hand_number,
                street: latestRoom.street,
                playerId: activeBot.id,
                durationMs: Math.max(delayMs, Date.now() - scheduledAtMs),
              };
            } else {
              // Non-fold action resets rapid chain-fold streak
              lastBotFoldRef.current = null;
            }
          }
        })
        .catch((err) => {
          console.error('Bot turn execution error:', err);
        })
        .finally(() => {
          if (botTurnGuardRef.current === guardKey) {
            botTurnGuardRef.current = null;
          }
          if (roomRef.current?.id === latestRoom.id) {
            void syncByRoomId(latestRoom.id);
          }
        });
    }, delayMs);

    return () => clearScheduledAiTurn();
  }, [
    room?.id,
    room?.game_mode,
    room?.status,
    room?.street,
    room?.hand_number,
    room?.current_turn_seat,
    room?.current_bet,
    room?.pot,
    room?.turn_deadline_at,
    room?.version,
    players,
    botExecutorRank,
    serverClockOffsetMs,
    syncByRoomId,
    clearScheduledAiTurn,
  ]);

  const handleSyncProfile = useCallback(async (nickname: string) => {
    const cleanNick = nickname.trim();
    if (!cleanNick || !isSupabaseConfigured) return;
    try {
      const profile = await ensurePlayerProfile(cleanNick);
      setMyProfile(profile);
      setUserId(profile.user_id);
      saveLastNickname(profile.nickname);
    } catch {
      // fail silently on background lobby nickname sync
    }
  }, []);

  const handleUpdateNickname = useCallback(
    async (newNickname: string): Promise<UpdateNicknameResult> => {
      if (!isSupabaseConfigured) {
        return { ok: false, error: 'AUTH_REQUIRED' };
      }

      // 1. Initial anonymous guest setup -> 0% duplicate friction via `create_guest_nickname` (`name#1234`)
      let res: UpdateNicknameResult;
      if (authState.isGuest && !myProfile) {
        res = await createGuestNickname(newNickname);
      } else if (!authState.isGuest && (!myProfile || authState.hasGuestTag)) {
        // 2. Permanent linked member setting pure unique name for first time or stripping #tag
        const promoted = await promoteLinkedNickname(newNickname);
        if (promoted.ok) {
          res = {
            ok: true,
            nickname: promoted.nickname,
            profile: promoted.profile ?? null,
          };
        } else {
          res = {
            ok: false,
            error:
              promoted.status === 'conflict'
                ? 'DUPLICATE_NICKNAME'
                : promoted.error ?? 'INVALID_NICKNAME',
          };
        }
      } else {
        // 3. Existing profile rename -> preserves 7-day cooldown & active-game guards
        res = await updateNickname(newNickname);
      }

      if (res.ok) {
        const cleanNick = res.nickname ?? newNickname.trim();
        saveLastNickname(cleanNick);
        if (res.profile) {
          setMyProfile(res.profile);
          setUserId(res.profile.user_id);
          userIdRef.current = res.profile.user_id;
        }
        if (supabase) {
          const { data } = await supabase.auth.getSession();
          if (data.session?.user) {
            setAuthUser(data.session.user);
            setUserId(data.session.user.id);
            userIdRef.current = data.session.user.id;
            if (!res.profile) {
              const latest = await fetchMyProfile(data.session.user.id);
              if (latest) setMyProfile(latest);
            }
          }
        }
      } else if (res.error === 'COOLDOWN_ACTIVE' && userIdRef.current) {
        void refreshMyProfile();
      }
      return res;
    },
    [authState.isGuest, authState.hasGuestTag, myProfile, refreshMyProfile],
  );

  const handleResolveLinkConflict = useCallback(
    async (customNickname: string): Promise<PromoteLinkedNicknameResult> => {
      const res = await promoteLinkedNickname(customNickname);
      if (res.ok && res.nickname) {
        if (res.profile) setMyProfile(res.profile);
        saveLastNickname(res.nickname);
        setLinkConflict(null);
        setAuthToast(
          `연동 완료! 이제 '${res.nickname}' 닉네임과 훈장을 평생 소유합니다.`,
        );
        void refreshMyProfile();
      }
      return res;
    },
    [refreshMyProfile],
  );

  const handleLinkSocialAccount = useCallback(
    async (provider: SocialProvider): Promise<{ ok: boolean; error?: string }> => {
      if (!isSupabaseConfigured) {
        return { ok: false, error: 'Supabase가 설정되지 않았습니다.' };
      }
      setError(null);
      const res = await linkSocialIdentity(provider);
      if (res.identityAlreadyExists) {
        setExistingAccountPrompt({ provider });
        return { ok: false };
      }
      if (!res.ok) {
        return { ok: false, error: res.error };
      }
      return { ok: true };
    },
    [],
  );

  const handleSignInWithSocial = useCallback(
    async (provider: SocialProvider): Promise<{ ok: boolean; error?: string }> => {
      if (!isSupabaseConfigured) {
        return { ok: false, error: 'Supabase가 설정되지 않았습니다.' };
      }
      setError(null);
      setExistingAccountPrompt(null);
      clearStoredSession();
      const res = await signInWithSocialOAuth(provider);
      if (!res.ok) {
        return { ok: false, error: res.error };
      }
      return { ok: true };
    },
    [],
  );

  const handleSignOut = useCallback(async () => {
    if (!isSupabaseConfigured) return;
    setError(null);
    setIsBusy(true);
    try {
      clearStoredSession();
      await signOutSocialAccount();
      promotedAttemptKeyRef.current = null;
      setRoom(null);
      setPlayers([]);
      setHoleCardsByPlayerId({});
      setCurrentSettlement(null);
      setSettlementLoadedKey(null);
      setAuthUser(null);
      setUserId(null);
      userIdRef.current = null;
      setMyProfile(null);
      setMyBadges([]);
      setMyBadgeProgress([]);
      setMyRankedStanding(null);
      setActiveRankedRoom(null);
      setLinkConflict(null);
      setExistingAccountPrompt(null);
      setAuthToast('안전하게 로그아웃되었습니다.');
    } catch (err) {
      setError(err instanceof Error ? err.message : '로그아웃에 실패했습니다.');
    } finally {
      setIsBusy(false);
    }
  }, []);

  const handleEquipBadge = useCallback(
    async (badgeId: string | null): Promise<{ ok: boolean; error?: string }> => {
      if (!isSupabaseConfigured) {
        return { ok: false, error: 'Supabase가 설정되지 않았습니다.' };
      }
      try {
        const res = await equipBadge(badgeId);
        if (res.ok) {
          setMyProfile((prev) =>
            prev ? { ...prev, equipped_badge_id: res.equipped_badge_id } : prev,
          );
          void refreshMyProfile();
          return { ok: true };
        }
        return { ok: false, error: '훈장 장착에 실패했습니다.' };
      } catch (err) {
        const msg = err instanceof Error ? err.message : '훈장 장착에 실패했습니다.';
        void refreshMyProfile();
        return { ok: false, error: msg };
      }
    },
    [refreshMyProfile],
  );

  const handleCreateRoom = useCallback(
    async (
      nickname: string,
      gameMode: GameMode = 'offline',
      turnTimerSeconds?: FriendlyTurnTimerSeconds,
    ) => {
      setError(null);
      setIsBusy(true);
      try {
        const { room: createdRoom, player, profile } = await createRoom(
          nickname,
          gameMode,
          gameMode === 'online' ? sanitizeFriendlyTurnTimer(turnTimerSeconds) : undefined,
        );
        if (player.user_id) {
          setUserId(player.user_id);
          saveStoredSession({
            roomCode: createdRoom.code,
            nickname: player.nickname,
            userId: player.user_id,
          });
        }
        if (profile) setMyProfile(profile);
        const snap = await fetchRoomSnapshotById(createdRoom.id);
        if (snap) {
          setRoom(snap.room);
          setPlayers(snap.players);
        }
        if (window.location.search) {
          window.history.replaceState({}, '', window.location.pathname);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : '방 생성에 실패했습니다.');
      } finally {
        setIsBusy(false);
      }
    },
    [],
  );

  const handleJoinRankedQueue = useCallback(
    async (nickname: string) => {
      const cleanNick = nickname.trim();
      if (!cleanNick) {
        setError('닉네임을 입력한 뒤 랭크 매칭을 시작해 주세요.');
        return;
      }

      setError(null);
      setIsBusy(true);
      queueCancelledByUserRef.current = false;
      queueNotInQueueStreakRef.current = 0;
      queueNicknameRef.current = cleanNick;
      setRankedQueue((prev) => ({ ...prev, isSubmitting: true }));

      try {
        const res = await joinRankedQueue(cleanNick);
        if (supabase) {
          const { data } = await supabase.auth.getSession();
          const uid = data.session?.user?.id ?? null;
          if (uid) {
            setUserId(uid);
            userIdRef.current = uid;
            const latestProfile = await fetchMyProfile(uid);
            if (latestProfile) setMyProfile(latestProfile);
          }
        }

        if (
          (res.status === 'FORFEIT_COOLDOWN' || res.error === 'FORFEIT_COOLDOWN') &&
          res.cooldown_until
        ) {
          setRankedCooldownUntil(res.cooldown_until);
          setRankedQueue((prev) => ({ ...prev, isOpen: false, isSubmitting: false }));
          setError('반복 조기 기권으로 인해 공식 랭크전 이용이 일시 제한되어 있습니다.');
          return;
        }

        if (res.status === 'ACTIVE_RANKED_ROOM' && res.room_id) {
          setActiveRankedRoom({
            has_active_room: true,
            room_id: res.room_id,
            room_code: res.room_code ?? null,
            alive_count: res.alive_count,
            current_expected_rank: res.current_expected_rank ?? null,
          });
          setRankedQueue((prev) => ({ ...prev, isOpen: false, isSubmitting: false }));
          setError('진행 중인 랭크 게임이 있어 새 매칭을 시작할 수 없습니다. 게임으로 복귀하거나 기권해 주세요.');
          return;
        }

        if (res.status === 'matched' && res.matched_room_id) {
          await enterMatchedRankedRoom(res.matched_room_id);
          return;
        }

        setRankedQueue({
          isOpen: true,
          activeCount: res.active_count,
          waitSeconds: res.wait_seconds,
          isSubmitting: false,
          isEntering: false,
        });
      } catch (err) {
        setRankedQueue((prev) => ({
          ...prev,
          isOpen: false,
          isSubmitting: false,
          isEntering: false,
        }));
        setError(err instanceof Error ? err.message : '랭크 매칭 대기열 진입에 실패했습니다.');
      } finally {
        setIsBusy(false);
      }
    },
    [enterMatchedRankedRoom],
  );

  const handleCancelRankedQueue = useCallback(async () => {
    queueCancelledByUserRef.current = true;
    queueNotInQueueStreakRef.current = 0;
    setRankedQueue((prev) => ({ ...prev, isSubmitting: true }));
    try {
      const res = await leaveRankedQueue();
      if (res.status === 'matched' && res.matched_room_id) {
        await enterMatchedRankedRoom(res.matched_room_id);
        return;
      }
      setRankedQueue({
        isOpen: false,
        activeCount: 0,
        waitSeconds: 0,
        isSubmitting: false,
        isEntering: false,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : '매칭 취소에 실패했습니다.');
      setRankedQueue((prev) => ({
        ...prev,
        isOpen: false,
        isSubmitting: false,
        isEntering: false,
      }));
    }
  }, [enterMatchedRankedRoom]);

  const handleRejoinActiveRankedRoom = useCallback(async () => {
    if (!activeRankedRoom?.room_id) return;
    setError(null);
    setIsBusy(true);
    try {
      const res = await rejoinRankedRoom(activeRankedRoom.room_id);
      if (!res.rejoined && (res.reason === 'ROOM_FINISHED' || res.reason === 'ALREADY_ELIMINATED')) {
        setActiveRankedRoom(null);
        setError('이미 종료되거나 탈락 처리된 랭크 게임입니다. 이제 새 랭크 매칭을 시작할 수 있습니다.');
        await refreshMyProfile();
        return;
      }

      await enterMatchedRankedRoom(res.room_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : '랭크 게임 복귀에 실패했습니다.');
      await refreshActiveRankedRoom();
    } finally {
      setIsBusy(false);
    }
  }, [activeRankedRoom, enterMatchedRankedRoom, refreshActiveRankedRoom, refreshMyProfile]);

  const handleForfeitRankedMatch = useCallback(
    async (overrideRoomId?: string) => {
      const targetRoomId = overrideRoomId ?? roomRef.current?.id ?? activeRankedRoom?.room_id;
      if (!targetRoomId) return;

      setError(null);
      setIsBusy(true);
      clearScheduledAiTurn();

      try {
        const res = await forfeitRankedMatch(targetRoomId);

        // Clear local room session & active ranked lock so lobby immediately allows new ranked matches
        clearStoredSession();
        iceHeartRoomIdRef.current = null;
        iceHeartLastTriggerKeyRef.current = null;
        setRoom(null);
        setPlayers([]);
        setHoleCardsByPlayerId({});
        setCurrentSettlement(null);
        setSettlementLoadedKey(null);
        setMyIceHeartStatus(null);
        setActiveRankedRoom(null);
        if (res.cooldown_until) {
          setRankedCooldownUntil(res.cooldown_until);
        }

        showTimedToast(formatForfeitResultToast(res), 6000);
        await Promise.all([refreshMyProfile(), refreshActiveRankedRoom()]);
      } catch (err) {
        setError(err instanceof Error ? err.message : '기권 처리에 실패했습니다.');
        await refreshActiveRankedRoom();
      } finally {
        setIsBusy(false);
      }
    },
    [
      activeRankedRoom?.room_id,
      clearScheduledAiTurn,
      refreshActiveRankedRoom,
      refreshMyProfile,
      showTimedToast,
    ],
  );

  const handleJoinRoom = useCallback(
    async (code: string, nickname: string, expectedMode: JoinRoomExpectedMode) => {
      setError(null);
      setIsBusy(true);
      try {
        const { room: joinedRoom, player, profile } = await joinRoomByCode(
          code,
          nickname,
          expectedMode,
        );
        if (player.user_id) {
          setUserId(player.user_id);
          saveStoredSession({
            roomCode: joinedRoom.code,
            nickname: player.nickname,
            userId: player.user_id,
          });
        }
        if (profile) setMyProfile(profile);
        const snap = await fetchRoomSnapshotById(joinedRoom.id);
        if (snap) {
          setRoom(snap.room);
          setPlayers(snap.players);
        }
        if (window.location.search) {
          window.history.replaceState({}, '', window.location.pathname);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : '방 입장에 실패했습니다.');
      } finally {
        setIsBusy(false);
      }
    },
    [],
  );

  const handleUpdateFriendlyTurnTimer = useCallback(
    async (nextSeconds: FriendlyTurnTimerSeconds) => {
      const currentRoom = roomRef.current;
      if (
        !currentRoom ||
        currentRoom.status !== 'waiting' ||
        currentRoom.game_mode !== 'online' ||
        currentRoom.is_ranked
      ) {
        return;
      }

      const safeSeconds = sanitizeFriendlyTurnTimer(nextSeconds);
      if (resolveRoomTurnTimerSeconds(currentRoom) === safeSeconds) {
        return;
      }

      setError(null);
      setIsBusy(true);
      try {
        await updateFriendlyRoomTurnTimer(currentRoom.id, safeSeconds);
        await syncByRoomId(currentRoom.id);
      } catch (err) {
        setError(err instanceof Error ? err.message : '턴 제한 시간 변경에 실패했습니다.');
        await syncByRoomId(currentRoom.id);
      } finally {
        setIsBusy(false);
      }
    },
    [syncByRoomId],
  );

  const handleAddBot = useCallback(async () => {
    const currentRoom = roomRef.current;
    if (
      !currentRoom ||
      currentRoom.status !== 'waiting' ||
      currentRoom.game_mode !== 'online' ||
      currentRoom.is_ranked
    ) {
      return;
    }

    setError(null);
    setIsBusy(true);
    try {
      await addBotToRoom(currentRoom.id);
      await syncByRoomId(currentRoom.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'AI 봇 초대에 실패했습니다.');
    } finally {
      setIsBusy(false);
    }
  }, [syncByRoomId]);

  const handleRemoveBot = useCallback(
    async (playerId: string) => {
      const currentRoom = roomRef.current;
      if (
        !currentRoom ||
        currentRoom.status !== 'waiting' ||
        currentRoom.game_mode !== 'online' ||
        currentRoom.is_ranked
      ) {
        return;
      }

      setError(null);
      setIsBusy(true);
      try {
        await removeBotFromRoom(currentRoom.id, playerId);
        await syncByRoomId(currentRoom.id);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'AI 봇 제거에 실패했습니다.');
      } finally {
        setIsBusy(false);
      }
    },
    [syncByRoomId],
  );

  const handleStartGame = useCallback(async () => {
    const currentRoom = roomRef.current;
    const currentPlayers = playersRef.current;
    if (!currentRoom) return;

    setError(null);
    setIsBusy(true);
    try {
      const next = startGame(currentRoom, currentPlayers);
      const newVersion = await commitGameState(currentRoom.version, next);
      const committedRoom = { ...next.room, version: newVersion };
      setCurrentSettlement(null);
      setSettlementLoadedKey(null);
      setRoom(committedRoom);
      setPlayers(next.players);

      if (committedRoom.game_mode === 'online') {
        await runOnlineDealingForTransition(committedRoom.id, currentRoom, committedRoom);
        await syncByRoomId(committedRoom.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '게임 시작에 실패했습니다.');
      await syncByRoomId(currentRoom.id);
    } finally {
      setIsBusy(false);
    }
  }, [syncByRoomId]);

  const handleAction = useCallback(
    async (action: ActionType, raiseToAmount?: number) => {
      const currentRoom = roomRef.current;
      const currentPlayers = playersRef.current;
      if (!currentRoom || !userId) return;

      // Synchronous duplicate-tap / lag double-submit guard
      if (actionSubmittingRef.current) return;
      actionSubmittingRef.current = true;

      setError(null);
      setIsBusy(true);
      try {
        const next = applyPlayerAction(currentRoom, currentPlayers, userId, action, raiseToAmount);
        const newVersion = await commitGameState(currentRoom.version, next, {
          expectedHandNumber: currentRoom.hand_number,
          expectedStreet: currentRoom.street,
          requireMyTurn: true,
        });
        const committedRoom = { ...next.room, version: newVersion };
        setRoom(committedRoom);
        setPlayers(next.players);

        if (committedRoom.game_mode === 'online') {
          await runOnlineDealingForTransition(committedRoom.id, currentRoom, committedRoom);
          await syncByRoomId(committedRoom.id);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : '베팅 처리에 실패했습니다.');
        await syncByRoomId(currentRoom.id);
      } finally {
        actionSubmittingRef.current = false;
        setIsBusy(false);
      }
    },
    [userId, syncByRoomId],
  );

  // Offline mode manual showdown resolution (100% unchanged Phase 1 path)
  const handleResolveShowdown = useCallback(
    async (winnerIds: string[]) => {
      const currentRoom = roomRef.current;
      const currentPlayers = playersRef.current;
      if (!currentRoom) return;

      setError(null);
      setIsBusy(true);
      try {
        const next = resolveShowdown(currentRoom, currentPlayers, winnerIds);
        const newVersion = await commitGameState(currentRoom.version, next);
        const committedRoom = { ...next.room, version: newVersion };
        setRoom(committedRoom);
        setPlayers(next.players);

        if (committedRoom.game_mode === 'online') {
          await runOnlineDealingForTransition(committedRoom.id, currentRoom, committedRoom);
          await syncByRoomId(committedRoom.id);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : '승자 지정에 실패했습니다.');
        await syncByRoomId(currentRoom.id);
      } finally {
        setIsBusy(false);
      }
    },
    [syncByRoomId],
  );

  // Online mode: advance to next hand after current hand settlement has been viewed
  const handleStartNextHand = useCallback(async () => {
    const currentRoom = roomRef.current;
    const currentPlayers = playersRef.current;
    if (!currentRoom || currentRoom.game_mode !== 'online') return;

    setError(null);
    setIsBusy(true);
    try {
      const next = advanceToNextHand(currentRoom, currentPlayers);
      const newVersion = await commitGameState(currentRoom.version, next);
      const committedRoom = { ...next.room, version: newVersion };
      setCurrentSettlement(null);
      setSettlementLoadedKey(null);
      setHoleCardsByPlayerId({});
      setRoom(committedRoom);
      setPlayers(next.players);

      await runOnlineDealingForTransition(committedRoom.id, currentRoom, committedRoom);
      await syncByRoomId(committedRoom.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : '다음 핸드 시작에 실패했습니다.');
      await syncByRoomId(currentRoom.id);
    } finally {
      setIsBusy(false);
    }
  }, [syncByRoomId]);

  // Timed online rooms only: idempotent 5s server-side auto next hand trigger
  const handleAutoStartNextHand = useCallback(
    async (expectedHandNumber: number) => {
      const currentRoom = roomRef.current;
      const effectiveTurnTimer = currentRoom ? resolveRoomTurnTimerSeconds(currentRoom) : null;
      if (
        !currentRoom ||
        currentRoom.game_mode !== 'online' ||
        !effectiveTurnTimer ||
        currentRoom.status !== 'playing' ||
        currentRoom.street !== 'showdown' ||
        currentRoom.hand_number !== expectedHandNumber
      ) {
        return;
      }

      const guardKey = `${currentRoom.id}:${expectedHandNumber}`;
      if (autoNextHandGuardRef.current === guardKey) return;
      autoNextHandGuardRef.current = guardKey;

      try {
        const res = await autoStartNextHand(currentRoom.id, expectedHandNumber);
        if (res.started) {
          setCurrentSettlement(null);
          setSettlementLoadedKey(null);
          setHoleCardsByPlayerId({});
        }
      } catch (err) {
        console.error('Auto start next hand error:', err);
      } finally {
        await syncByRoomId(currentRoom.id);
        // Allow retry after 1.2s if server cooldown was slightly active or another race occurred
        window.setTimeout(() => {
          if (autoNextHandGuardRef.current === guardKey) {
            autoNextHandGuardRef.current = null;
          }
        }, 1200);
      }
    },
    [syncByRoomId],
  );

  // Online mode only: idempotent server timeout trigger (timed turns + Sit-Out 2s grace)
  const handleTriggerTurnTimeout = useCallback(async () => {
    const currentRoom = roomRef.current;
    if (
      !currentRoom ||
      currentRoom.game_mode !== 'online' ||
      !currentRoom.turn_deadline_at ||
      currentRoom.status !== 'playing' ||
      currentRoom.street === 'showdown'
    ) {
      return;
    }

    const guardKey = `${currentRoom.id}:${currentRoom.version}:${currentRoom.turn_deadline_at}`;
    if (timeoutGuardKeyRef.current === guardKey) return;
    timeoutGuardKeyRef.current = guardKey;

    try {
      await triggerTurnTimeout(currentRoom.id);
    } catch (err) {
      console.error('Turn timeout trigger error:', err);
    } finally {
      await syncByRoomId(currentRoom.id);
      // Allow retry after 1.5s if turn still hasn't moved (e.g. slight clock skew)
      window.setTimeout(() => {
        if (timeoutGuardKeyRef.current === guardKey) {
          timeoutGuardKeyRef.current = null;
        }
      }, 1500);
    }
  }, [syncByRoomId]);

  const handleToggleSitOut = useCallback(
    async (sitOut: boolean) => {
      const currentRoom = roomRef.current;
      if (!currentRoom || currentRoom.game_mode !== 'online') return;

      setError(null);
      setIsBusy(true);
      try {
        await setPlayerSitOut(currentRoom.id, sitOut);
        await syncByRoomId(currentRoom.id);
      } catch (err) {
        setError(err instanceof Error ? err.message : '자리 비움 상태 변경에 실패했습니다.');
      } finally {
        setIsBusy(false);
      }
    },
    [syncByRoomId],
  );

  const handleReturnToWaitingRoom = useCallback(async () => {
    const currentRoom = roomRef.current;
    if (!currentRoom || currentRoom.game_mode !== 'online' || currentRoom.is_ranked) {
      return;
    }

    setError(null);
    setIsBusy(true);
    try {
      await returnFriendlyRoomToWaiting(currentRoom.id);
      setCurrentSettlement(null);
      setSettlementLoadedKey(null);
      setHoleCardsByPlayerId({});
      await syncByRoomId(currentRoom.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : '대기실 복귀에 실패했습니다.');
      await syncByRoomId(currentRoom.id);
    } finally {
      setIsBusy(false);
    }
  }, [syncByRoomId]);

  const handleLeaveRoom = useCallback(async () => {
    const currentRoom = roomRef.current;
    const me = playersRef.current.find((p) => !p.is_bot && p.user_id === userId);

    setError(null);
    clearScheduledAiTurn();

    if (currentRoom && me) {
      if (currentRoom.game_mode === 'online' && currentRoom.is_ranked) {
        if (currentRoom.status === 'playing' && !isPlayerSpectatingEliminated(me)) {
          // Living official ranked player -> ALWAYS go through explicit forfeit settlement RPC
          await handleForfeitRankedMatch(currentRoom.id);
          return;
        }
        // Already eliminated spectator OR finished ranked match -> exit cleanly to lobby without penalty
      } else if (currentRoom.status === 'waiting') {
        try {
          await leaveOnlineRoom(currentRoom.id);
        } catch {
          try {
            await leaveWaitingRoom(currentRoom.id, me.id);
          } catch {
            // ignore if already removed
          }
        }
      } else if (currentRoom.status === 'playing' && currentRoom.game_mode === 'online') {
        setIsBusy(true);
        try {
          await leaveOnlineRoom(currentRoom.id);
        } catch (err) {
          setError(err instanceof Error ? err.message : '방 나가기 처리에 실패했습니다.');
          return;
        } finally {
          setIsBusy(false);
        }
      } else if (
        currentRoom.status === 'finished' &&
        currentRoom.game_mode === 'online' &&
        !currentRoom.is_ranked
      ) {
        try {
          await leaveFinishedFriendlyRoom(currentRoom.id);
        } catch {
          // best-effort: never trap user on finished screen
        }
      }
    }

    // Clear ONLY the 1-second reconnect key; preserve holdem_ui_prefs (4-color deck, sound)
    clearStoredSession();
    iceHeartRoomIdRef.current = null;
    iceHeartLastTriggerKeyRef.current = null;
    setRoom(null);
    setPlayers([]);
    setHoleCardsByPlayerId({});
    setCurrentSettlement(null);
    setSettlementLoadedKey(null);
    setMyIceHeartStatus(null);
    await Promise.all([refreshMyProfile(), refreshActiveRankedRoom()]);
  }, [
    userId,
    clearScheduledAiTurn,
    handleForfeitRankedMatch,
    refreshMyProfile,
    refreshActiveRankedRoom,
  ]);

  const me = players.find((p) => !p.is_bot && p.user_id === userId) ?? null;

  const effectiveRankedCooldownUntil = useMemo(() => {
    const a = rankedCooldownUntil ? new Date(rankedCooldownUntil).getTime() : 0;
    const b = myProfile?.ranked_cooldown_until
      ? new Date(myProfile.ranked_cooldown_until).getTime()
      : 0;
    if (a <= 0 && b <= 0) return null;
    return a >= b ? rankedCooldownUntil : (myProfile?.ranked_cooldown_until ?? null);
  }, [rankedCooldownUntil, myProfile?.ranked_cooldown_until]);

  return {
    room,
    players,
    holeCardsByPlayerId,
    currentSettlement,
    myProfile,
    myBadges,
    myBadgeProgress,
    myRankedStanding,
    myIceHeartStatus,
    showIceHeartSuccessToast,
    iceHeartToastNonce,
    roomPlayerMetaByUserId,
    activeRankedRoom,
    rankedCooldownUntil: effectiveRankedCooldownUntil,
    rankedQueue,
    serverClockOffsetMs,
    isSettlingOnline,
    authState,
    authToast,
    clearAuthToast: () => setAuthToast(null),
    linkConflict,
    resolveLinkConflict: handleResolveLinkConflict,
    dismissLinkConflict: () => setLinkConflict(null),
    existingAccountPrompt,
    dismissExistingAccountPrompt: () => setExistingAccountPrompt(null),
    linkSocialAccount: handleLinkSocialAccount,
    signInWithSocial: handleSignInWithSocial,
    signOut: handleSignOut,
    userId,
    me,
    isHost,
    isBootstrapping,
    isBusy,
    error,
    clearError: () => setError(null),
    isRealtimeConnected,
    syncProfile: handleSyncProfile,
    updateNickname: handleUpdateNickname,
    equipBadge: handleEquipBadge,
    refreshProfile: refreshMyProfile,
    createRoom: handleCreateRoom,
    joinRoom: handleJoinRoom,
    updateFriendlyTurnTimer: handleUpdateFriendlyTurnTimer,
    addBot: handleAddBot,
    removeBot: handleRemoveBot,
    joinRankedQueue: handleJoinRankedQueue,
    cancelRankedQueue: handleCancelRankedQueue,
    rejoinActiveRankedRoom: handleRejoinActiveRankedRoom,
    forfeitRankedMatch: handleForfeitRankedMatch,
    startGame: handleStartGame,
    performAction: handleAction,
    resolveShowdown: handleResolveShowdown,
    startNextHand: handleStartNextHand,
    autoStartNextHand: handleAutoStartNextHand,
    triggerTurnTimeout: handleTriggerTurnTimeout,
    toggleSitOut: handleToggleSitOut,
    returnToWaitingRoom: handleReturnToWaitingRoom,
    leaveRoom: handleLeaveRoom,
    refreshRoom: () => (room ? syncByRoomId(room.id) : Promise.resolve()),
  };
}

