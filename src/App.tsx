import { useMemo, useState } from 'react';
import { PartyPopper, Spade, X } from 'lucide-react';
import { APP_NAME } from './constants/branding';
import {
  AccountLinkModal,
  type AccountLinkModalMode,
  ExistingAccountConfirmModal,
  LinkedNicknameConflictModal,
} from './components/AccountLinkModal';
import { EntryScreen } from './components/EntryScreen';
import { FinalStandings } from './components/FinalStandings';
import { FriendlyChatHeaderButton } from './components/FriendlyChatButton';
import { FriendlyChatOverlay } from './components/FriendlyChatOverlay';
import { IceHeartSuccessToast } from './components/IceHeartHud';
import { PokerTable } from './components/PokerTable';
import { WaitingLobby } from './components/WaitingLobby';
import { useFriendlyChat } from './hooks/useFriendlyChat';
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
    myIceHeartStatus,
    showIceHeartSuccessToast,
    iceHeartToastNonce,
    roomPlayerMetaByUserId,
    activeRankedRoom,
    rankedCooldownUntil,
    rankedQueue,
    serverClockOffsetMs,
    isSettlingOnline,
    authState,
    authToast,
    clearAuthToast,
    linkConflict,
    resolveLinkConflict,
    existingAccountPrompt,
    dismissExistingAccountPrompt,
    linkSocialAccount,
    signInWithSocial,
    signOut,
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
    updateFriendlyTurnTimer,
    addBot,
    removeBot,
    joinRankedQueue,
    cancelRankedQueue,
    rejoinActiveRankedRoom,
    forfeitRankedMatch,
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

  const friendlyChat = useFriendlyChat({ room, players, me });
  const humanPlayerCount = useMemo(
    () => players.filter((p) => !p.is_bot).length,
    [players],
  );

  const [accountLinkModal, setAccountLinkModal] = useState<{
    isOpen: boolean;
    mode: AccountLinkModalMode;
  }>({ isOpen: false, mode: 'link' });

  const openAccountLinkModal = (mode: AccountLinkModalMode = 'link') => {
    setAccountLinkModal({ isOpen: true, mode });
  };

  const initialInvite = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    const code = (params.get('room') ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    const rawMode = (params.get('mode') ?? '').toLowerCase();
    const mode: 'friendly' | 'offline' = rawMode === 'offline' ? 'offline' : 'friendly';
    return { code, mode };
  }, []);

  if (isBootstrapping) {
    return (
      <div className="min-h-dvh arena-backdrop flex flex-col items-center justify-center gap-3 text-slate-300">
        <div className="w-12 h-12 rounded-2xl arena-panel border-emerald-400/35 flex items-center justify-center animate-pulse">
          <Spade className="w-6 h-6 text-emerald-300" />
        </div>
        <div className="text-center">
          <p className="text-sm font-extrabold text-slate-100">{APP_NAME}</p>
          <p className="text-xs text-slate-400 mt-0.5">테이블에 재접속 중...</p>
        </div>
      </div>
    );
  }

  const globalAuthOverlays = (
    <>
      {/* Global Top-Layer Arcade Portal Ice Heart Snipe Banner (never unmounts across view switches, 4.5s) */}
      <IceHeartSuccessToast
        visible={showIceHeartSuccessToast}
        triggerNonce={iceHeartToastNonce}
      />

      {/* Celebratory Auth / Promotion Toast */}
      {authToast && (
        <div className="fixed top-3 left-1/2 -translate-x-1/2 z-[70] w-[calc(100%-1.5rem)] max-w-md pointer-events-auto">
          <div className="rounded-2xl arena-elevated border-emerald-400/40 px-3.5 py-2.5 shadow-[0_18px_48px_rgba(0,0,0,0.72)] flex items-center justify-between gap-2.5">
            <div className="flex items-center gap-2 min-w-0">
              <PartyPopper className="w-4 h-4 text-[#D4B982] shrink-0" />
              <span className="text-xs font-extrabold text-slate-100 leading-snug">
                {authToast}
              </span>
            </div>
            <button
              type="button"
              onClick={clearAuthToast}
              aria-label="알림 닫기"
              className="p-1 rounded-lg text-slate-400 hover:text-slate-100 shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Common Kakao / Google Social Link & Existing Recovery Modal */}
      <AccountLinkModal
        isOpen={accountLinkModal.isOpen}
        mode={accountLinkModal.mode}
        onLinkSocial={linkSocialAccount}
        onSignInSocial={signInWithSocial}
        onClose={() => setAccountLinkModal((prev) => ({ ...prev, isOpen: false }))}
      />

      {/* Existing Account Collision (`identity_already_exists`) Confirmation Modal */}
      <ExistingAccountConfirmModal
        isOpen={Boolean(existingAccountPrompt)}
        provider={existingAccountPrompt?.provider ?? null}
        onConfirmSwitch={signInWithSocial}
        onClose={dismissExistingAccountPrompt}
      />

      {/* Post-Link Celebratory Pure Nickname Conflict Modal */}
      <LinkedNicknameConflictModal
        isOpen={Boolean(linkConflict)}
        attemptedNickname={linkConflict?.attemptedNickname ?? ''}
        onResolve={resolveLinkConflict}
      />
    </>
  );

  const mainView = !room ? (
    <EntryScreen
      initialRoomCode={initialInvite.code}
      initialJoinMode={initialInvite.mode}
      authState={authState}
      myProfile={myProfile}
      myBadges={myBadges}
      myBadgeProgress={myBadgeProgress}
      myRankedStanding={myRankedStanding}
      activeRankedRoom={activeRankedRoom}
      rankedCooldownUntil={rankedCooldownUntil}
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
      onForfeitActiveRankedRoom={() =>
        forfeitRankedMatch(activeRankedRoom?.room_id ?? undefined)
      }
      onOpenAccountLink={openAccountLinkModal}
      onSignOut={signOut}
      onClearError={clearError}
    />
  ) : room.status === 'waiting' ? (
    <WaitingLobby
      room={room}
      players={players}
      roomPlayerMetaByUserId={roomPlayerMetaByUserId}
      me={me}
      isHost={isHost}
      isBusy={isBusy}
      error={error}
      chatHeaderButton={
        <FriendlyChatHeaderButton
          isEnabled={friendlyChat.isEnabled}
          isOpen={friendlyChat.isOpen}
          unreadCount={friendlyChat.unreadCount}
          onClick={friendlyChat.toggleChat}
          variant="compact"
        />
      }
      onUpdateTurnTimer={updateFriendlyTurnTimer}
      onAddBot={addBot}
      onRemoveBot={removeBot}
      onStartGame={startGame}
      onLeaveRoom={leaveRoom}
    />
  ) : room.status === 'finished' ? (
    <FinalStandings
      room={room}
      players={players}
      lastSettlement={currentSettlement}
      myProfile={myProfile}
      isGuest={authState.isGuest}
      me={me}
      isHost={isHost}
      isBusy={isBusy}
      error={error}
      chatHeaderButton={
        <FriendlyChatHeaderButton
          isEnabled={friendlyChat.isEnabled}
          isOpen={friendlyChat.isOpen}
          unreadCount={friendlyChat.unreadCount}
          onClick={friendlyChat.toggleChat}
          variant="pill"
        />
      }
      onEquipBadge={equipBadge}
      onOpenAccountLink={() => openAccountLinkModal('link')}
      onReturnToWaitingRoom={returnToWaitingRoom}
      onRestartGame={startGame}
      onLeaveRoom={leaveRoom}
    />
  ) : (
    <PokerTable
      room={room}
      players={players}
      holeCardsByPlayerId={holeCardsByPlayerId}
      currentSettlement={currentSettlement}
      myIceHeartStatus={myIceHeartStatus}
      roomPlayerMetaByUserId={roomPlayerMetaByUserId}
      serverClockOffsetMs={serverClockOffsetMs}
      isSettlingOnline={isSettlingOnline}
      me={me}
      isHost={isHost}
      isBusy={isBusy}
      isRealtimeConnected={isRealtimeConnected}
      activeChatBubbles={friendlyChat.isEnabled ? friendlyChat.activeBubbles : undefined}
      chatHeaderButton={
        <FriendlyChatHeaderButton
          isEnabled={friendlyChat.isEnabled}
          isOpen={friendlyChat.isOpen}
          unreadCount={friendlyChat.unreadCount}
          onClick={friendlyChat.toggleChat}
          variant="compact"
        />
      }
      error={error}
      onAction={performAction}
      onResolveShowdown={resolveShowdown}
      onStartNextHand={startNextHand}
      onAutoStartNextHand={autoStartNextHand}
      onTriggerTurnTimeout={triggerTurnTimeout}
      onToggleSitOut={toggleSitOut}
      onRefresh={refreshRoom}
      onForfeitRankedMatch={() => forfeitRankedMatch(room.id)}
      onLeaveRoom={leaveRoom}
    />
  );

  return (
    <>
      {mainView}
      <FriendlyChatOverlay chat={friendlyChat} humanCount={humanPlayerCount} />
      {globalAuthOverlays}
    </>
  );
}

export default App;
