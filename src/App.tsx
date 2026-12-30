import { useMemo } from 'react';
import { Spade } from 'lucide-react';
import { APP_NAME } from './constants/branding';
import { EntryScreen } from './components/EntryScreen';
import { FinalStandings } from './components/FinalStandings';
import { PokerTable } from './components/PokerTable';
import { WaitingLobby } from './components/WaitingLobby';
import { useHoldemRoom } from './hooks/useHoldemRoom';

export function App() {
  const {
    room,
    players,
    holeCardsByPlayerId,
    currentSettlement,
    myProfile,
    myBadges,
    myBadgeProgress,
    myRankedStanding,
    roomPlayerMetaByUserId,
    activeRankedRoom,
    rankedQueue,
    serverClockOffsetMs,
    isSettlingOnline,
    me,
    isHost,
    isBootstrapping,
    isBusy,
    error,
    clearError,
    isRealtimeConnected,
    updateNickname,
    equipBadge,
    createRoom,
    joinRoom,
    addBot,
    removeBot,
    joinRankedQueue,
    cancelRankedQueue,
    rejoinActiveRankedRoom,
    startGame,
    performAction,
    resolveShowdown,
    startNextHand,
    autoStartNextHand,
    triggerTurnTimeout,
    toggleSitOut,
    returnToWaitingRoom,
    leaveRoom,
    refreshRoom,
  } = useHoldemRoom();

  const initialInvite = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    const code = (params.get('room') ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    const rawMode = (params.get('mode') ?? '').toLowerCase();
    const mode: 'friendly' | 'offline' = rawMode === 'offline' ? 'offline' : 'friendly';
    return { code, mode };
  }, []);

  if (isBootstrapping) {
    return (
      <div className="min-h-dvh flex flex-col items-center justify-center gap-3 text-slate-300">
        <div className="w-12 h-12 rounded-2xl bg-emerald-950/80 border border-amber-400/40 flex items-center justify-center animate-pulse">
          <Spade className="w-6 h-6 text-amber-400" />
        </div>
        <div className="text-center">
          <p className="text-sm font-extrabold text-slate-100">{APP_NAME}</p>
          <p className="text-xs text-slate-400 mt-0.5">테이블에 재접속 중...</p>
        </div>
      </div>
    );
  }

  if (!room) {
    return (
      <EntryScreen
        initialRoomCode={initialInvite.code}
        initialJoinMode={initialInvite.mode}
        myProfile={myProfile}
        myBadges={myBadges}
        myBadgeProgress={myBadgeProgress}
        myRankedStanding={myRankedStanding}
        activeRankedRoom={activeRankedRoom}
        rankedQueue={rankedQueue}
        serverClockOffsetMs={serverClockOffsetMs}
        isBusy={isBusy}
        error={error}
        onUpdateNickname={updateNickname}
        onEquipBadge={equipBadge}
        onCreateRoom={createRoom}
        onJoinRoom={joinRoom}
        onJoinRankedQueue={joinRankedQueue}
        onCancelRankedQueue={cancelRankedQueue}
        onRejoinActiveRankedRoom={rejoinActiveRankedRoom}
        onClearError={clearError}
      />
    );
  }

  if (room.status === 'waiting') {
    return (
      <WaitingLobby
        room={room}
        players={players}
        me={me}
        isHost={isHost}
        isBusy={isBusy}
        error={error}
        onAddBot={addBot}
        onRemoveBot={removeBot}
        onStartGame={startGame}
        onLeaveRoom={leaveRoom}
      />
    );
  }

  if (room.status === 'finished') {
    return (
      <FinalStandings
        room={room}
        players={players}
        lastSettlement={currentSettlement}
        myProfile={myProfile}
        me={me}
        isHost={isHost}
        isBusy={isBusy}
        error={error}
        onEquipBadge={equipBadge}
        onReturnToWaitingRoom={returnToWaitingRoom}
        onRestartGame={startGame}
        onLeaveRoom={leaveRoom}
      />
    );
  }

  return (
    <PokerTable
      room={room}
      players={players}
      holeCardsByPlayerId={holeCardsByPlayerId}
      currentSettlement={currentSettlement}
      roomPlayerMetaByUserId={roomPlayerMetaByUserId}
      serverClockOffsetMs={serverClockOffsetMs}
      isSettlingOnline={isSettlingOnline}
      me={me}
      isHost={isHost}
      isBusy={isBusy}
      isRealtimeConnected={isRealtimeConnected}
      error={error}
      onAction={performAction}
      onResolveShowdown={resolveShowdown}
      onStartNextHand={startNextHand}
      onAutoStartNextHand={autoStartNextHand}
      onTriggerTurnTimeout={triggerTurnTimeout}
      onToggleSitOut={toggleSitOut}
      onRefresh={refreshRoom}
      onLeaveRoom={leaveRoom}
    />
  );
}

export default App;
