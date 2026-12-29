import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ActionType,
  GameMode,
  HandSettlementRecord,
  Player,
  PlayerHoleCards,
  PlayerProfile,
  Room,
} from '../types/game';
import {
  advanceToNextHand,
  applyPlayerAction,
  resolveShowdown,
  startGame,
} from '../lib/pokerEngine';
import {
  dealNextRunoutStreet,
  executeOnlineServerSettlement,
  prepareAllInRunoutReveal,
} from '../lib/onlineShowdownService';
import {
  autoStartNextHand,
  commitGameState,
  createRoom,
  dealCommunityCards,
  dealOnlineHand,
  ensurePlayerProfile,
  fetchHandSettlement,
  fetchMyProfile,
  fetchRoomSnapshotByCode,
  fetchRoomSnapshotById,
  fetchServerClockOffsetMs,
  fetchVisibleHoleCards,
  joinRoomByCode,
  leaveOnlineRoom,
  leaveWaitingRoom,
  setPlayerSitOut,
  triggerTurnTimeout,
} from '../lib/roomService';
import {
  clearStoredSession,
  loadLastNickname,
  loadStoredSession,
  saveStoredSession,
} from '../lib/storage';
import { isSupabaseConfigured, supabase } from '../lib/supabase';

const RUNOUT_STEP_DELAY_MS = 1200;
const FALLBACK_OFFSET_MS = 1400;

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
  const [holeCardsByUserId, setHoleCardsByUserId] = useState<Record<string, PlayerHoleCards>>({});
  const [currentSettlement, setCurrentSettlement] = useState<HandSettlementRecord | null>(null);
  const [settlementLoadedKey, setSettlementLoadedKey] = useState<string | null>(null);
  const [myProfile, setMyProfile] = useState<PlayerProfile | null>(null);
  const [serverClockOffsetMs, setServerClockOffsetMs] = useState<number>(0);
  const [isSettlingOnline, setIsSettlingOnline] = useState(false);
  const [syncTick, setSyncTick] = useState(0);
  const [userId, setUserId] = useState<string | null>(null);
  const [isBootstrapping, setIsBootstrapping] = useState(true);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isRealtimeConnected, setIsRealtimeConnected] = useState(false);

  const roomRef = useRef<Room | null>(null);
  const playersRef = useRef<Player[]>([]);
  const orchestratorStepRef = useRef<string | null>(null);
  const timeoutGuardKeyRef = useRef<string | null>(null);
  const autoNextHandGuardRef = useRef<string | null>(null);
  roomRef.current = room;
  playersRef.current = players;

  const syncByRoomId = useCallback(async (roomId: string) => {
    try {
      const snap = await fetchRoomSnapshotById(roomId);
      if (!snap) {
        clearStoredSession();
        setRoom(null);
        setPlayers([]);
        setHoleCardsByUserId({});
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

  // 1-second auto-reconnect on mount (localStorage + persisted Supabase Anonymous Auth session)
  useEffect(() => {
    let active = true;

    async function bootstrap() {
      if (!isSupabaseConfigured || !supabase) {
        if (active) setIsBootstrapping(false);
        return;
      }

      try {
        const { data } = await supabase.auth.getSession();
        const currentUid = data.session?.user?.id ?? null;
        if (active && currentUid) setUserId(currentUid);

        // Sync server clock offset in background for accurate turn countdown
        void fetchServerClockOffsetMs()
          .then((offset) => {
            if (active) setServerClockOffsetMs(offset);
          })
          .catch(() => {});

        // Load or initialize 1,000 LP rank profile if user already signed in
        if (currentUid) {
          const existingProfile = await fetchMyProfile(currentUid);
          if (active && existingProfile) {
            setMyProfile(existingProfile);
          } else {
            const lastNick = loadLastNickname().trim();
            if (lastNick) {
              try {
                const ensured = await ensurePlayerProfile(lastNick);
                if (active) setMyProfile(ensured);
              } catch {
                // ignore if migration not applied yet
              }
            }
          }
        }

        const stored = loadStoredSession();
        if (stored && currentUid && stored.userId === currentUid) {
          const snap = await fetchRoomSnapshotByCode(stored.roomCode);
          if (snap && snap.players.some((p) => p.user_id === currentUid)) {
            if (active) {
              setRoom(snap.room);
              setPlayers(snap.players);
            }
          } else {
            clearStoredSession();
          }
        }
      } catch (err) {
        console.error('Bootstrap error:', err);
      } finally {
        if (active) setIsBootstrapping(false);
      }
    }

    bootstrap();
    return () => {
      active = false;
    };
  }, []);

  // Realtime subscription + visibilitychange refresh (handles KakaoTalk / app switching seamlessly)
  useEffect(() => {
    const client = supabase;
    if (!room?.id || !client) return;
    const roomId = room.id;

    const channel = client
      .channel(`holdem-room-${roomId}`)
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
        setIsRealtimeConnected(status === 'SUBSCRIBED');
        if (status === 'SUBSCRIBED') {
          void syncByRoomId(roomId);
        }
      });

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void syncByRoomId(roomId);
        void fetchServerClockOffsetMs()
          .then((offset) => setServerClockOffsetMs(offset))
          .catch(() => {});
      }
    };

    const handleOnline = () => {
      void syncByRoomId(roomId);
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
      void client.removeChannel(channel);
      setIsRealtimeConnected(false);
    };
  }, [room?.id, syncByRoomId]);

  // Online mode only: re-fetch visible hole cards (strictly via RLS) and current hand settlement
  useEffect(() => {
    let active = true;

    async function loadOnlineHandData() {
      if (!room || room.game_mode !== 'online' || room.hand_number < 1 || room.status === 'waiting') {
        if (active) {
          setHoleCardsByUserId({});
          setCurrentSettlement(null);
          setSettlementLoadedKey(null);
        }
        return;
      }

      const handKey = `${room.id}:${room.hand_number}`;

      try {
        const [holeRows, settlementRow] = await Promise.all([
          fetchVisibleHoleCards(room.id, room.hand_number),
          fetchHandSettlement(room.id, room.hand_number),
        ]);

        if (!active) return;

        const mapped: Record<string, PlayerHoleCards> = {};
        for (const row of holeRows) {
          mapped[row.user_id] = row;
        }
        setHoleCardsByUserId(mapped);
        setCurrentSettlement(settlementRow);
        setSettlementLoadedKey(handKey);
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

  const isHost = Boolean(room && userId && room.host_user_id === userId);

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

      const delay = isHost ? 120 : FALLBACK_OFFSET_MS;
      const timer = window.setTimeout(() => {
        const latestRoom = roomRef.current;
        if (!latestRoom || latestRoom.hand_number !== room.hand_number || latestRoom.pot <= 0) {
          return;
        }
        orchestratorStepRef.current = stepKey;
        setIsSettlingOnline(true);

        void executeOnlineServerSettlement(latestRoom)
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
        (c) => holeCardsByUserId[c.user_id]?.is_revealed === true,
      );

      if (!allContendersRevealed) {
        // Step C1: Reveal surviving contenders' hole cards FIRST before peeling board cards
        const stepKey = `${handKey}:runout_reveal`;
        if (orchestratorStepRef.current === stepKey) return;

        const delay = isHost ? 100 : 1000;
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

      const delay = isHost ? RUNOUT_STEP_DELAY_MS : RUNOUT_STEP_DELAY_MS + FALLBACK_OFFSET_MS;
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

    const delay = isHost ? 350 : 350 + FALLBACK_OFFSET_MS;
    const timer = window.setTimeout(() => {
      const latestRoom = roomRef.current;
      if (!latestRoom || latestRoom.hand_number !== room.hand_number || latestRoom.pot <= 0) {
        return;
      }

      orchestratorStepRef.current = stepKey;
      setIsSettlingOnline(true);

      void executeOnlineServerSettlement(latestRoom)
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
    holeCardsByUserId,
    currentSettlement,
    settlementLoadedKey,
    isHost,
    syncByRoomId,
  ]);

  const handleSyncProfile = useCallback(async (nickname: string) => {
    const cleanNick = nickname.trim();
    if (!cleanNick || !isSupabaseConfigured) return;
    try {
      const profile = await ensurePlayerProfile(cleanNick);
      setMyProfile(profile);
      setUserId(profile.user_id);
    } catch {
      // fail silently on background lobby nickname blur
    }
  }, []);

  const handleCreateRoom = useCallback(
    async (
      nickname: string,
      gameMode: GameMode = 'offline',
      turnTimerSeconds: number | null = null,
    ) => {
      setError(null);
      setIsBusy(true);
      try {
        const { room: createdRoom, player, profile } = await createRoom(
          nickname,
          gameMode,
          turnTimerSeconds,
        );
        setUserId(player.user_id);
        if (profile) setMyProfile(profile);
        saveStoredSession({
          roomCode: createdRoom.code,
          nickname: player.nickname,
          userId: player.user_id,
        });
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

  const handleJoinRoom = useCallback(async (code: string, nickname: string) => {
    setError(null);
    setIsBusy(true);
    try {
      const { room: joinedRoom, player, profile } = await joinRoomByCode(code, nickname);
      setUserId(player.user_id);
      if (profile) setMyProfile(profile);
      saveStoredSession({
        roomCode: joinedRoom.code,
        nickname: player.nickname,
        userId: player.user_id,
      });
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
  }, []);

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

      setError(null);
      setIsBusy(true);
      try {
        const next = applyPlayerAction(currentRoom, currentPlayers, userId, action, raiseToAmount);
        const newVersion = await commitGameState(currentRoom.version, next);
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
      setHoleCardsByUserId({});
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
      if (
        !currentRoom ||
        currentRoom.game_mode !== 'online' ||
        !currentRoom.turn_timer_seconds ||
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
          setHoleCardsByUserId({});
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

  const handleLeaveRoom = useCallback(async () => {
    const currentRoom = roomRef.current;
    const me = playersRef.current.find((p) => p.user_id === userId);

    setError(null);
    if (currentRoom && me) {
      if (currentRoom.status === 'waiting') {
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
      }
    }

    // Clear ONLY the 1-second reconnect key; preserve holdem_ui_prefs (4-color deck, timer sound)
    clearStoredSession();
    setRoom(null);
    setPlayers([]);
    setHoleCardsByUserId({});
    setCurrentSettlement(null);
    setSettlementLoadedKey(null);
  }, [userId]);

  const me = players.find((p) => p.user_id === userId) ?? null;

  return {
    room,
    players,
    holeCardsByUserId,
    currentSettlement,
    myProfile,
    serverClockOffsetMs,
    isSettlingOnline,
    userId,
    me,
    isHost,
    isBootstrapping,
    isBusy,
    error,
    clearError: () => setError(null),
    isRealtimeConnected,
    syncProfile: handleSyncProfile,
    createRoom: handleCreateRoom,
    joinRoom: handleJoinRoom,
    startGame: handleStartGame,
    performAction: handleAction,
    resolveShowdown: handleResolveShowdown,
    startNextHand: handleStartNextHand,
    autoStartNextHand: handleAutoStartNextHand,
    triggerTurnTimeout: handleTriggerTurnTimeout,
    toggleSitOut: handleToggleSitOut,
    leaveRoom: handleLeaveRoom,
    refreshRoom: () => (room ? syncByRoomId(room.id) : Promise.resolve()),
  };
}

