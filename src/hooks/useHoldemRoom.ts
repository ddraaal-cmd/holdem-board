import { useCallback, useEffect, useRef, useState } from 'react';
import type { ActionType, Player, Room } from '../types/game';
import { applyPlayerAction, resolveShowdown, startGame } from '../lib/pokerEngine';
import {
  commitGameState,
  createRoom,
  fetchRoomSnapshotByCode,
  fetchRoomSnapshotById,
  joinRoomByCode,
  leaveWaitingRoom,
} from '../lib/roomService';
import { clearStoredSession, loadStoredSession, saveStoredSession } from '../lib/storage';
import { isSupabaseConfigured, supabase } from '../lib/supabase';

export function useHoldemRoom() {
  const [room, setRoom] = useState<Room | null>(null);
  const [players, setPlayers] = useState<Player[]>([]);
  const [userId, setUserId] = useState<string | null>(null);
  const [isBootstrapping, setIsBootstrapping] = useState(true);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isRealtimeConnected, setIsRealtimeConnected] = useState(false);

  const roomRef = useRef<Room | null>(null);
  const playersRef = useRef<Player[]>([]);
  roomRef.current = room;
  playersRef.current = players;

  const syncByRoomId = useCallback(async (roomId: string) => {
    try {
      const snap = await fetchRoomSnapshotById(roomId);
      if (!snap) {
        clearStoredSession();
        setRoom(null);
        setPlayers([]);
        return;
      }
      setRoom(snap.room);
      setPlayers(snap.players);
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
      .subscribe((status) => {
        setIsRealtimeConnected(status === 'SUBSCRIBED');
        if (status === 'SUBSCRIBED') {
          void syncByRoomId(roomId);
        }
      });

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void syncByRoomId(roomId);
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

  const handleCreateRoom = useCallback(async (nickname: string) => {
    setError(null);
    setIsBusy(true);
    try {
      const { room: createdRoom, player } = await createRoom(nickname);
      setUserId(player.user_id);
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
      // Clean ?room= param if present
      if (window.location.search) {
        window.history.replaceState({}, '', window.location.pathname);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '방 생성에 실패했습니다.');
    } finally {
      setIsBusy(false);
    }
  }, []);

  const handleJoinRoom = useCallback(async (code: string, nickname: string) => {
    setError(null);
    setIsBusy(true);
    try {
      const { room: joinedRoom, player } = await joinRoomByCode(code, nickname);
      setUserId(player.user_id);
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
      setRoom({ ...next.room, version: newVersion });
      setPlayers(next.players);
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
        setRoom({ ...next.room, version: newVersion });
        setPlayers(next.players);
      } catch (err) {
        setError(err instanceof Error ? err.message : '베팅 처리에 실패했습니다.');
        await syncByRoomId(currentRoom.id);
      } finally {
        setIsBusy(false);
      }
    },
    [userId, syncByRoomId],
  );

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
        setRoom({ ...next.room, version: newVersion });
        setPlayers(next.players);
      } catch (err) {
        setError(err instanceof Error ? err.message : '승자 지정에 실패했습니다.');
        await syncByRoomId(currentRoom.id);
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
    if (currentRoom && me && currentRoom.status === 'waiting') {
      try {
        await leaveWaitingRoom(currentRoom.id, me.id);
      } catch {
        // ignore if already removed
      }
    }

    clearStoredSession();
    setRoom(null);
    setPlayers([]);
  }, [userId]);

  const me = players.find((p) => p.user_id === userId) ?? null;
  const isHost = Boolean(room && userId && room.host_user_id === userId);

  return {
    room,
    players,
    userId,
    me,
    isHost,
    isBootstrapping,
    isBusy,
    error,
    clearError: () => setError(null),
    isRealtimeConnected,
    createRoom: handleCreateRoom,
    joinRoom: handleJoinRoom,
    startGame: handleStartGame,
    performAction: handleAction,
    resolveShowdown: handleResolveShowdown,
    leaveRoom: handleLeaveRoom,
    refreshRoom: () => (room ? syncByRoomId(room.id) : Promise.resolve()),
  };
}
