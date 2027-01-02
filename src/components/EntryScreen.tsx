import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Award,
  Coins,
  LogIn,
  PlusCircle,
  RotateCcw,
  ScrollText,
  Settings,
  Shield,
  ShieldCheck,
  Spade,
  Timer,
  Trophy,
  Users,
  X,
} from 'lucide-react';
import { isWeeklyBadgeActive, OFFICIAL_BADGES } from '../constants/badges';
import { APP_NAME, APP_SUBTITLE } from '../constants/branding';
import type {
  ActiveRankedRoomInfo,
  AuthAccountState,
  GameMode,
  MyRankedStanding,
  PlayerProfile,
  UpdateNicknameResult,
  UserBadge,
  UserBadgeProgress,
} from '../types/game';
import type { RankedQueueViewState } from '../hooks/useHoldemRoom';
import { formatCooldownMMSS } from '../lib/rankedLp';
import type { JoinRoomExpectedMode } from '../lib/roomAccess';
import { isSupabaseConfigured } from '../lib/supabase';
import { type FriendlyTurnTimerSeconds } from '../lib/turnTimer';
import type { AccountLinkModalMode } from './AccountLinkModal';
import { AccountSettingsModal } from './AccountSettingsModal';
import { ArenaStageRings } from './ArenaStageRings';
import { BadgeCollectionModal } from './BadgeCollectionModal';
import {
  FriendlyRoomModal,
  type RoomSheetMode,
  type RoomSheetTab,
} from './FriendlyRoomModal';
import { LeaderboardModal } from './LeaderboardModal';
import { NicknameEditModal } from './NicknameEditModal';
import { RankedQueueModal } from './RankedQueueModal';
import { RecentMatchesModal } from './RecentMatchesModal';
import { SoundToggleButton } from './SoundToggleButton';
import { TierCarousel3D } from './TierCarousel3D';
import { TierEmblem } from './TierEmblem';
import { TierGuideModal } from './TierGuideModal';

interface EntryScreenProps {
  initialRoomCode: string;
  initialJoinMode?: JoinRoomExpectedMode;
  authState: AuthAccountState;
  myProfile: PlayerProfile | null;
  myBadges: UserBadge[];
  myBadgeProgress: UserBadgeProgress[];
  myRankedStanding: MyRankedStanding | null;
  activeRankedRoom: ActiveRankedRoomInfo | null;
  rankedCooldownUntil: string | null;
  rankedQueue: RankedQueueViewState;
  serverClockOffsetMs: number;
  isBusy: boolean;
  error: string | null;
  onUpdateNickname: (nickname: string) => Promise<UpdateNicknameResult>;
  onEquipBadge: (badgeId: string | null) => Promise<{ ok: boolean; error?: string }>;
  onCreateRoom: (
    nickname: string,
    gameMode: GameMode,
    turnTimerSeconds?: FriendlyTurnTimerSeconds,
  ) => Promise<void>;
  onJoinRoom: (
    code: string,
    nickname: string,
    expectedMode: JoinRoomExpectedMode,
  ) => Promise<void>;
  onJoinRankedQueue: (nickname: string) => Promise<void>;
  onCancelRankedQueue: () => Promise<void>;
  onRejoinActiveRankedRoom: () => Promise<void>;
  onForfeitActiveRankedRoom: () => Promise<void>;
  onOpenAccountLink: (mode?: AccountLinkModalMode) => void;
  onSignOut: () => Promise<void>;
  onClearError: () => void;
}

type LobbyPlayMode = 'ranked' | 'friendly' | 'offline';

type PendingAction =
  | { type: 'ranked' }
  | { type: 'create_friendly'; turnTimerSeconds: FriendlyTurnTimerSeconds }
  | { type: 'join_friendly'; code: string }
  | { type: 'create_offline' }
  | { type: 'join_offline'; code: string };

const sanitizeRoomCode = (raw: string) =>
  raw.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 6);

export function EntryScreen({
  initialRoomCode,
  initialJoinMode = 'friendly',
  authState,
  myProfile,
  myBadges,
  myBadgeProgress,
  myRankedStanding,
  activeRankedRoom,
  rankedCooldownUntil,
  rankedQueue,
  serverClockOffsetMs,
  isBusy,
  error,
  onUpdateNickname,
  onEquipBadge,
  onCreateRoom,
  onJoinRoom,
  onJoinRankedQueue,
  onCancelRankedQueue,
  onRejoinActiveRankedRoom,
  onForfeitActiveRankedRoom,
  onOpenAccountLink,
  onSignOut,
  onClearError,
}: EntryScreenProps) {
  const cleanInitialCode = sanitizeRoomCode(initialRoomCode);

  const [playMode, setPlayMode] = useState<LobbyPlayMode>(() => {
    if (cleanInitialCode) {
      return initialJoinMode === 'offline' ? 'offline' : 'friendly';
    }
    return 'ranked';
  });

  const [roomSheet, setRoomSheet] = useState<{
    isOpen: boolean;
    mode: RoomSheetMode;
    tab: RoomSheetTab;
    initialCode: string;
  }>(() => ({
    isOpen: Boolean(cleanInitialCode),
    mode: initialJoinMode === 'offline' ? 'offline' : 'friendly',
    tab: cleanInitialCode ? 'join' : 'create',
    initialCode: cleanInitialCode,
  }));

  const [returnToMyTierNonce, setReturnToMyTierNonce] = useState(0);
  const [isAccountSettingsOpen, setIsAccountSettingsOpen] = useState(false);
  const [isNicknameModalOpen, setIsNicknameModalOpen] = useState(false);
  const [isLeaderboardOpen, setIsLeaderboardOpen] = useState(false);
  const [isBadgeCollectionOpen, setIsBadgeCollectionOpen] = useState(false);
  const [isRecentMatchesOpen, setIsRecentMatchesOpen] = useState(false);
  const [syncedStoredTickets, setSyncedStoredTickets] = useState<number | null>(null);
  const [isTierGuideOpen, setIsTierGuideOpen] = useState(false);
  const [isLobbyForfeitModalOpen, setIsLobbyForfeitModalOpen] = useState(false);
  const [cooldownTickNowMs, setCooldownTickNowMs] = useState<number>(() => Date.now());
  const [nicknameContextHint, setNicknameContextHint] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);

  const effectiveNickname = myProfile?.nickname?.trim() ?? '';
  const userLp = myProfile?.lp ?? 1000;
  const hasActiveRankedLock = Boolean(activeRankedRoom?.has_active_room && activeRankedRoom.room_id);
  const rankedGamesPlayed = myProfile?.games_played ?? 0;
  const beginnerShieldRemaining = Math.max(0, 3 - rankedGamesPlayed);
  const godEyeTickets = syncedStoredTickets ?? myProfile?.god_eye_tickets ?? 0;

  const cooldownUntilMs = rankedCooldownUntil ? new Date(rankedCooldownUntil).getTime() : 0;
  const cooldownRemainingSec =
    Number.isFinite(cooldownUntilMs) && cooldownUntilMs > 0
      ? Math.max(0, Math.ceil((cooldownUntilMs - (cooldownTickNowMs + serverClockOffsetMs)) / 1000))
      : 0;
  const isRankedCooldownActive = cooldownRemainingSec > 0;

  useEffect(() => {
    if (!Number.isFinite(cooldownUntilMs) || cooldownUntilMs <= 0) return;
    setCooldownTickNowMs(Date.now());
    if (cooldownUntilMs <= Date.now() + serverClockOffsetMs) return;

    const timer = window.setInterval(() => {
      const now = Date.now();
      setCooldownTickNowMs(now);
      if (cooldownUntilMs <= now + serverClockOffsetMs) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownUntilMs, serverClockOffsetMs]);

  const nowMs = Date.now() + serverClockOffsetMs;
  const equippedBadgeRow = myProfile?.equipped_badge_id
    ? myBadges.find((b) => b.badge_id === myProfile.equipped_badge_id) ?? null
    : null;
  const unlockedBadgeCount = OFFICIAL_BADGES.filter((def) => {
    const owned = myBadges.find((b) => b.badge_id === def.id);
    if (!owned) return false;
    if (def.id === 'weekly_top_100') return isWeeklyBadgeActive(owned.metadata, nowMs);
    return true;
  }).length;

  const runActionWithNickname = (action: PendingAction, nick: string) => {
    switch (action.type) {
      case 'ranked':
        void onJoinRankedQueue(nick);
        break;
      case 'create_friendly':
        setRoomSheet((prev) => ({ ...prev, isOpen: false }));
        void onCreateRoom(nick, 'online', action.turnTimerSeconds);
        break;
      case 'join_friendly':
        setRoomSheet((prev) => ({ ...prev, isOpen: false }));
        void onJoinRoom(action.code, nick, 'friendly');
        break;
      case 'create_offline':
        setRoomSheet((prev) => ({ ...prev, isOpen: false }));
        void onCreateRoom(nick, 'offline');
        break;
      case 'join_offline':
        setRoomSheet((prev) => ({ ...prev, isOpen: false }));
        void onJoinRoom(action.code, nick, 'offline');
        break;
    }
  };

  const ensureNickAndRun = (action: PendingAction) => {
    onClearError();
    if (effectiveNickname) {
      runActionWithNickname(action, effectiveNickname);
      return;
    }
    setRoomSheet((prev) => ({ ...prev, isOpen: false }));
    setPendingAction(action);
    setNicknameContextHint('시작하기 전에 테이블에서 사용할 닉네임(2~12자)을 먼저 설정해 주세요.');
    setIsNicknameModalOpen(true);
  };

  const handleOpenNicknameModal = () => {
    onClearError();
    setPendingAction(null);
    setNicknameContextHint(null);
    setIsNicknameModalOpen(true);
  };

  const openRoomSheet = (mode: RoomSheetMode, tab: RoomSheetTab) => {
    onClearError();
    setRoomSheet({
      isOpen: true,
      mode,
      tab,
      initialCode: '',
    });
  };

  return (
    <div className="lobby-viewport arena-stage-base relative isolate w-full flex flex-col">
      {/* Dedicated Non-Interactive Arena Background Layer (Top Spotlight + Concentric Rings) */}
      <ArenaStageRings variant="lobby" />

      <div className="lobby-shell relative z-10 bg-transparent w-full max-w-md md:max-w-lg mx-auto flex-1 min-h-0 flex flex-col px-3.5 pt-2.5">
        {/* =============================================================== */}
        {/* 1. Top 1-Row Slim Transparent HUD                               */}
        {/* =============================================================== */}
        <header className="shrink-0 flex items-center justify-between gap-2">
          {/* Left: My Tier Mini Badge + Nickname + Current LP (tap returns carousel to my tier) */}
          <button
            type="button"
            onClick={() => setReturnToMyTierNonce((n) => n + 1)}
            title="내 현재 티어 카드로 복귀"
            className="min-w-0 max-w-[64%] inline-flex items-center gap-2 pl-1.5 pr-2.5 py-[2px] rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.09] active:scale-[0.98] touch-manipulation transition"
          >
            <TierEmblem lp={userLp} size="sm" highlightRing />
            <span className="text-xs font-extrabold text-slate-100 truncate">
              {myProfile ? myProfile.nickname : '닉네임 미설정'}
            </span>
            <span className="text-[11px] font-mono font-extrabold text-[#D4B982] shrink-0">
              {userLp.toLocaleString()} LP
            </span>
          </button>

          {/* Right: Sound Toggle + Account/Settings Button */}
          <div className="flex items-center gap-1.5 shrink-0">
            <SoundToggleButton variant="pill" />
            <button
              type="button"
              onClick={() => setIsAccountSettingsOpen(true)}
              aria-label="계정 및 설정 열기"
              title="계정 · 프로필 설정"
              className="relative h-8 w-8 rounded-xl bg-white/[0.04] hover:bg-white/[0.09] border border-white/[0.09] text-slate-300 hover:text-emerald-200 flex items-center justify-center active:scale-95 touch-manipulation transition"
            >
              <Settings className="w-4 h-4" />
              {(authState.isGuest || !myProfile) && isSupabaseConfigured && (
                <span
                  aria-hidden="true"
                  className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full bg-emerald-400"
                />
              )}
            </button>
          </div>
        </header>

        {/* Compact Arena Brand Title (zero clipping, blends cleanly with top spotlight) */}
        <div className="lobby-brand-row shrink-0 flex items-center justify-center gap-2 mt-2 mb-0.5 px-1">
          <span className="w-5 h-5 rounded-md bg-emerald-500/15 border border-emerald-400/35 flex items-center justify-center shrink-0">
            <Spade className="w-3 h-3 text-emerald-300 fill-emerald-300/20" />
          </span>
          <h1 className="text-sm sm:text-base font-black tracking-tight text-slate-50 whitespace-nowrap">
            {APP_NAME}
          </h1>
          <span className="text-white/20 text-xs select-none" aria-hidden="true">
            ·
          </span>
          <span className="text-[11px] sm:text-xs font-semibold text-slate-400 whitespace-nowrap">
            {APP_SUBTITLE}
          </span>
        </div>

        {/* Optional Compact System/Error Strip (only rendered when needed) */}
        {!isSupabaseConfigured && (
          <div className="shrink-0 mt-1 rounded-xl bg-amber-950/45 border border-[#D4B982]/35 px-2.5 py-1.5 text-[10.5px] text-amber-100 flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 text-[#D4B982] shrink-0" />
            <span className="truncate">
              Supabase <code className="font-mono">.env</code> 환경 변수 설정이 필요합니다.
            </span>
          </div>
        )}

        {error && !roomSheet.isOpen && (
          <div className="shrink-0 mt-1 rounded-xl bg-rose-950/70 border border-rose-500/40 px-2.5 py-1.5 text-[11px] text-rose-200 flex items-center justify-between gap-2">
            <span className="truncate">{error}</span>
            <button
              type="button"
              onClick={onClearError}
              aria-label="오류 닫기"
              className="p-0.5 rounded text-rose-300 hover:text-white shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* =============================================================== */}
        {/* 2. Center Stage: 3D Infinite Circular Tier Carousel + Gauge     */}
        {/* =============================================================== */}
        <main className="flex-1 min-h-0 flex flex-col items-center justify-center py-1 bg-transparent">
          <TierCarousel3D
            userLp={userLp}
            returnToMyTierNonce={returnToMyTierNonce}
            onOpenTierGuide={() => setIsTierGuideOpen(true)}
          />
        </main>

        {/* =============================================================== */}
        {/* 3. Bottom Fixed Area: Play Action Dock + Slim Util Bar          */}
        {/* =============================================================== */}
        <footer className="lobby-bottom-footer shrink-0 flex flex-col gap-2 pt-1">
          {/* Play Action Dock */}
          <section className="lobby-action-dock rounded-2xl arena-panel p-2.5 space-y-2 shadow-[0_14px_36px_rgba(0,0,0,0.45)]">
            {/* 3-Mode Segmented Switcher */}
            <div
              role="tablist"
              aria-label="게임 모드 선택"
              className="grid grid-cols-[minmax(0,0.86fr)_minmax(0,0.86fr)_minmax(0,1.28fr)] gap-1 p-1 rounded-xl arena-inset"
            >
              {(
                [
                  { id: 'ranked', label: '랭크전', icon: Shield },
                  { id: 'friendly', label: '친선전', icon: Users },
                  { id: 'offline', label: '오프라인 칩 보드', icon: Coins },
                ] as const
              ).map((tab) => {
                const Icon = tab.icon;
                const selected = playMode === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => {
                      setPlayMode(tab.id);
                      onClearError();
                    }}
                    className={`h-8 px-1.5 rounded-lg text-[10.5px] sm:text-[11px] font-extrabold flex items-center justify-center gap-1 whitespace-nowrap touch-manipulation transition ${
                      selected
                        ? 'bg-emerald-500/20 border border-emerald-400/40 text-emerald-100 shadow-sm'
                        : 'border border-transparent text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <Icon className="w-3 h-3 shrink-0" />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Fixed-Height Action Slot (zero vertical jump when switching modes) */}
            <div className="min-h-[48px] flex items-center">
              {playMode === 'ranked' ? (
                hasActiveRankedLock ? (
                  <div className="w-full flex items-stretch gap-2">
                    <button
                      type="button"
                      disabled={isBusy || !isSupabaseConfigured}
                      onClick={() => void onRejoinActiveRankedRoom()}
                      className="flex-1 h-12 px-3 rounded-xl arena-cta-emerald font-black text-xs sm:text-sm flex items-center justify-center gap-1.5 disabled:opacity-45 touch-manipulation transition whitespace-nowrap"
                    >
                      <RotateCcw className="w-4 h-4 shrink-0" />
                      <span>{isBusy ? '복귀 중...' : '진행 중인 랭크전 복귀'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={isBusy || !isSupabaseConfigured}
                      onClick={() => setIsLobbyForfeitModalOpen(true)}
                      className="h-12 px-3.5 rounded-xl bg-rose-950/70 hover:bg-rose-900/75 border border-rose-500/35 text-rose-200 font-bold text-xs active:scale-[0.98] disabled:opacity-45 touch-manipulation transition shrink-0 whitespace-nowrap"
                    >
                      기권
                    </button>
                  </div>
                ) : isRankedCooldownActive ? (
                  <button
                    type="button"
                    disabled
                    className="w-full h-12 px-4 rounded-xl arena-inset border-rose-500/35 text-rose-200 font-extrabold text-xs sm:text-sm flex items-center justify-center gap-2 cursor-not-allowed"
                  >
                    <Timer className="w-4 h-4 text-rose-400 shrink-0" />
                    <span className="font-mono">
                      조기 기권 제한 · {formatCooldownMMSS(cooldownRemainingSec)} 후 가능
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={isBusy || rankedQueue.isSubmitting || !isSupabaseConfigured}
                    onClick={() => ensureNickAndRun({ type: 'ranked' })}
                    className="w-full h-12 px-4 rounded-xl arena-cta-emerald font-black text-sm flex items-center justify-between gap-2 disabled:opacity-45 touch-manipulation transition"
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <Shield className="w-4 h-4 shrink-0" />
                      <span className="truncate">랭크전 매칭 시작</span>
                      {beginnerShieldRemaining > 0 && (
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-[#041510]/20 text-[#041510] text-[10px] font-extrabold shrink-0">
                          <ShieldCheck className="w-3 h-3 shrink-0" />
                          <span>보호막 {beginnerShieldRemaining}/3</span>
                        </span>
                      )}
                    </span>
                    <ArrowRight className="w-4 h-4 shrink-0" />
                  </button>
                )
              ) : playMode === 'friendly' ? (
                <div className="w-full grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={isBusy || !isSupabaseConfigured}
                    onClick={() => openRoomSheet('friendly', 'create')}
                    className="h-12 px-3 rounded-xl arena-cta-emerald font-black text-xs sm:text-sm flex items-center justify-center gap-1.5 disabled:opacity-45 touch-manipulation transition"
                  >
                    <PlusCircle className="w-4 h-4 shrink-0" />
                    <span>방 만들기</span>
                  </button>
                  <button
                    type="button"
                    disabled={isBusy || !isSupabaseConfigured}
                    onClick={() => openRoomSheet('friendly', 'join')}
                    className="h-12 px-3 rounded-xl bg-white/[0.06] hover:bg-white/[0.11] border border-white/12 text-slate-100 font-extrabold text-xs sm:text-sm flex items-center justify-center gap-1.5 active:scale-[0.98] disabled:opacity-45 touch-manipulation transition"
                  >
                    <LogIn className="w-4 h-4 text-emerald-300 shrink-0" />
                    <span>방 코드 입장</span>
                  </button>
                </div>
              ) : (
                <div className="w-full grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={isBusy || !isSupabaseConfigured}
                    onClick={() => openRoomSheet('offline', 'create')}
                    className="h-12 px-3 rounded-xl arena-cta-emerald font-black text-xs sm:text-sm flex items-center justify-center gap-1.5 disabled:opacity-45 touch-manipulation transition"
                  >
                    <PlusCircle className="w-4 h-4 shrink-0" />
                    <span>칩 보드 만들기</span>
                  </button>
                  <button
                    type="button"
                    disabled={isBusy || !isSupabaseConfigured}
                    onClick={() => openRoomSheet('offline', 'join')}
                    className="h-12 px-3 rounded-xl bg-white/[0.06] hover:bg-white/[0.11] border border-white/12 text-slate-100 font-extrabold text-xs sm:text-sm flex items-center justify-center gap-1.5 active:scale-[0.98] disabled:opacity-45 touch-manipulation transition"
                  >
                    <LogIn className="w-4 h-4 text-emerald-300 shrink-0" />
                    <span>방 코드 입장</span>
                  </button>
                </div>
              )}
            </div>
          </section>

          {/* Slim Util Bar (Monochrome Deep Teal + Subtle Emerald Accent — zero rainbow borders) */}
          <nav
            aria-label="아레나 기록 및 랭킹"
            className="grid grid-cols-3 gap-2"
          >
            <button
              type="button"
              disabled={!isSupabaseConfigured}
              onClick={() => setIsLeaderboardOpen(true)}
              className="h-10 px-2 rounded-xl arena-panel hover:border-emerald-400/35 text-[11px] font-bold text-slate-200 hover:text-emerald-200 flex items-center justify-center gap-1.5 active:scale-[0.98] disabled:opacity-40 touch-manipulation transition"
            >
              <Trophy className="w-3.5 h-3.5 text-[#D4B982] shrink-0" />
              <span className="truncate">Top 100</span>
            </button>
            <button
              type="button"
              disabled={!isSupabaseConfigured}
              onClick={() => setIsBadgeCollectionOpen(true)}
              className="h-10 px-2 rounded-xl arena-panel hover:border-emerald-400/35 text-[11px] font-bold text-slate-200 hover:text-emerald-200 flex items-center justify-center gap-1.5 active:scale-[0.98] disabled:opacity-40 touch-manipulation transition"
            >
              <Award className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span className="truncate">
                훈장 ({unlockedBadgeCount}/{OFFICIAL_BADGES.length})
              </span>
            </button>
            <button
              type="button"
              disabled={!isSupabaseConfigured}
              onClick={() => setIsRecentMatchesOpen(true)}
              className="h-10 px-2 rounded-xl arena-panel hover:border-emerald-400/35 text-[11px] font-bold text-slate-200 hover:text-emerald-200 flex items-center justify-center gap-1.5 active:scale-[0.98] disabled:opacity-40 touch-manipulation transition"
            >
              <ScrollText className="w-3.5 h-3.5 text-slate-300 shrink-0" />
              <span className="truncate">최근 전적</span>
            </button>
          </nav>
        </footer>

        {/* Uncompressible Bottom Safe Spacer for Netlify Badge (always visible inside 100dvh) */}
        <div
          aria-hidden="true"
          data-testid="netlify-safe-spacer"
          className="shrink-0 w-full pointer-events-none"
          style={{ height: 'var(--safe-bottom-netlify)' }}
        />
      </div>

      {/* ================================================================= */}
      {/* Common Modals & Overlays                                          */}
      {/* ================================================================= */}

      {/* Account & Profile Settings Modal */}
      <AccountSettingsModal
        isOpen={isAccountSettingsOpen}
        isSupabaseConfigured={isSupabaseConfigured}
        authState={authState}
        myProfile={myProfile}
        equippedBadge={equippedBadgeRow}
        myRankedStanding={myRankedStanding}
        godEyeTickets={godEyeTickets}
        hasActiveRankedLock={hasActiveRankedLock}
        isBusy={isBusy}
        nowMs={nowMs}
        onOpenNicknameModal={handleOpenNicknameModal}
        onOpenAccountLink={onOpenAccountLink}
        onOpenTierGuide={() => setIsTierGuideOpen(true)}
        onSignOut={onSignOut}
        onClose={() => setIsAccountSettingsOpen(false)}
      />

      {/* Friendly / Offline Room Create & Code Join Sheet */}
      <FriendlyRoomModal
        isOpen={roomSheet.isOpen}
        mode={roomSheet.mode}
        initialTab={roomSheet.tab}
        initialCode={roomSheet.initialCode}
        isSupabaseConfigured={isSupabaseConfigured}
        isBusy={isBusy}
        error={error}
        onCreateFriendly={(turnTimerSeconds) =>
          ensureNickAndRun({ type: 'create_friendly', turnTimerSeconds })
        }
        onJoinFriendly={(code) => ensureNickAndRun({ type: 'join_friendly', code })}
        onCreateOffline={() => ensureNickAndRun({ type: 'create_offline' })}
        onJoinOffline={(code) => ensureNickAndRun({ type: 'join_offline', code })}
        onClearError={onClearError}
        onClose={() => setRoomSheet((prev) => ({ ...prev, isOpen: false }))}
      />

      {/* Nickname Setup / Edit Modal */}
      <NicknameEditModal
        isOpen={isNicknameModalOpen}
        myProfile={myProfile}
        isGuest={authState.isGuest}
        serverClockOffsetMs={serverClockOffsetMs}
        hasActiveGame={hasActiveRankedLock || rankedQueue.isOpen}
        contextHint={nicknameContextHint}
        onClose={() => {
          setIsNicknameModalOpen(false);
          setPendingAction(null);
          setNicknameContextHint(null);
        }}
        onSubmitNickname={onUpdateNickname}
        onOpenExistingAccountLogin={() => onOpenAccountLink('signin')}
        onOpenAccountLink={() => onOpenAccountLink('link')}
        onSuccess={(savedNickname) => {
          if (pendingAction) {
            const actionToRun = pendingAction;
            setPendingAction(null);
            setNicknameContextHint(null);
            runActionWithNickname(actionToRun, savedNickname);
          }
        }}
      />

      {/* 6-Max Ranked Matchmaking Queue Overlay */}
      <RankedQueueModal
        queue={rankedQueue}
        rankedGamesPlayed={rankedGamesPlayed}
        onCancel={onCancelRankedQueue}
      />

      {/* Official Top 100 Real-Time Leaderboard Overlay */}
      <LeaderboardModal
        isOpen={isLeaderboardOpen}
        myProfile={myProfile}
        initialMyStanding={myRankedStanding}
        serverClockOffsetMs={serverClockOffsetMs}
        onClose={() => setIsLeaderboardOpen(false)}
      />

      {/* Official 18-Badge Collection & Equip Overlay */}
      <BadgeCollectionModal
        isOpen={isBadgeCollectionOpen}
        authState={authState}
        myProfile={myProfile}
        myBadges={myBadges}
        myBadgeProgress={myBadgeProgress}
        myRankedStanding={myRankedStanding}
        serverClockOffsetMs={serverClockOffsetMs}
        onEquipBadge={onEquipBadge}
        onOpenAccountLink={() => {
          setIsBadgeCollectionOpen(false);
          onOpenAccountLink('link');
        }}
        onSignOut={async () => {
          setIsBadgeCollectionOpen(false);
          await onSignOut();
        }}
        onClose={() => setIsBadgeCollectionOpen(false)}
      />

      {/* Lobby Active Ranked Match Forfeit Confirmation Modal */}
      {hasActiveRankedLock && isLobbyForfeitModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#020a0d]/80 backdrop-blur-sm p-4 pb-[var(--safe-bottom-netlify)]"
          onClick={() => {
            if (!isBusy) setIsLobbyForfeitModalOpen(false);
          }}
          role="dialog"
          aria-modal="true"
          aria-labelledby="lobby-forfeit-modal-title"
        >
          <div
            className="w-full max-w-sm rounded-2xl arena-elevated border-rose-500/35 p-5 shadow-[0_24px_64px_rgba(0,0,0,0.72)] space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-rose-500/15 border border-rose-500/35 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-4.5 h-4.5 text-rose-400" />
                </div>
                <h2
                  id="lobby-forfeit-modal-title"
                  className="text-sm sm:text-base font-extrabold text-slate-100 leading-snug"
                >
                  진행 중인 랭크전을 기권하시겠습니까?
                </h2>
              </div>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => setIsLobbyForfeitModalOpen(false)}
                aria-label="닫기"
                className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-400 hover:text-slate-200 flex items-center justify-center disabled:opacity-40 touch-manipulation shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-xl arena-inset border-rose-500/25 p-3.5 space-y-2">
              <p className="text-xs leading-relaxed text-slate-300">
                지금 기권하면 현재 최하위 등수(
                <span className="font-extrabold text-rose-300">
                  예상{' '}
                  {activeRankedRoom?.current_expected_rank ??
                    activeRankedRoom?.alive_count ??
                    6}
                  위
                </span>
                )로 패배가 즉시 확정되며 LP가 차감됩니다. 기권 정산이 끝나면 즉시 새 공식 랭크전을
                시작할 수 있습니다.
              </p>
              <p className="text-[11px] font-semibold text-[#D4B982] leading-snug pt-2 border-t border-white/10">
                짧은 시간 내 반복 조기 기권 시 공식 랭크전 이용이 일시 제한됩니다.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => setIsLobbyForfeitModalOpen(false)}
                className="min-h-[44px] rounded-xl bg-white/[0.06] hover:bg-white/[0.11] border border-white/10 text-slate-200 font-bold text-sm active:scale-[0.98] disabled:opacity-50 touch-manipulation transition"
              >
                취소
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => {
                  void onForfeitActiveRankedRoom().finally(() => {
                    setIsLobbyForfeitModalOpen(false);
                  });
                }}
                className="min-h-[44px] rounded-xl bg-rose-600 hover:bg-rose-500 border border-rose-400/45 text-white font-extrabold text-sm shadow-lg shadow-rose-950/50 active:scale-[0.98] disabled:opacity-50 touch-manipulation transition"
              >
                {isBusy ? '기권 처리 중...' : '기권하고 나가기'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Trump Card Tier LP Reference Modal */}
      <TierGuideModal
        isOpen={isTierGuideOpen}
        currentLp={userLp}
        onClose={() => setIsTierGuideOpen(false)}
      />

      {/* Recent 10 Finished Matches & AI God's Eye Archive Modal */}
      <RecentMatchesModal
        isOpen={isRecentMatchesOpen}
        hasAuthSession={Boolean(authState.userId)}
        hasProfileNickname={Boolean(effectiveNickname)}
        fallbackTickets={godEyeTickets}
        serverClockOffsetMs={serverClockOffsetMs}
        myUserId={authState.userId}
        myNickname={myProfile?.nickname ?? null}
        onStoredTicketsSynced={setSyncedStoredTickets}
        onOpenNicknameSetup={handleOpenNicknameModal}
        onClose={() => setIsRecentMatchesOpen(false)}
      />
    </div>
  );
}
