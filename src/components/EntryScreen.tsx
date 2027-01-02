import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Award,
  ChevronDown,
  Coins,
  Eye,
  HelpCircle,
  Link2,
  LogIn,
  LogOut,
  Pencil,
  PlusCircle,
  RotateCcw,
  ScrollText,
  Shield,
  ShieldCheck,
  Spade,
  Timer,
  Trophy,
  Users,
  X,
} from 'lucide-react';
import {
  formatRankedStandingLabel,
  isWeeklyBadgeActive,
  OFFICIAL_BADGES,
} from '../constants/badges';
import { APP_NAME, APP_NAME_EN, APP_SUBTITLE, MODE_LABELS } from '../constants/branding';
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
import {
  type FriendlyRoomInvitePreview,
  fetchFriendlyRoomInvitePreview,
} from '../lib/roomService';
import { isSupabaseConfigured } from '../lib/supabase';
import {
  DEFAULT_FRIENDLY_TURN_TIMER_SECONDS,
  FRIENDLY_TURN_TIMER_OPTION_META,
  type FriendlyTurnTimerSeconds,
  formatTurnTimerLabel,
  getFriendlyTurnTimerMeta,
} from '../lib/turnTimer';
import { formatProviderLabel } from '../utils/authHelper';
import type { AccountLinkModalMode } from './AccountLinkModal';
import { BadgeCollectionModal } from './BadgeCollectionModal';
import { BadgeMiniPill } from './BadgeMiniPill';
import { LeaderboardModal } from './LeaderboardModal';
import { NicknameEditModal } from './NicknameEditModal';
import { RankedQueueModal } from './RankedQueueModal';
import { RecentMatchesModal } from './RecentMatchesModal';
import { SoundToggleButton } from './SoundToggleButton';
import { TierEmblem } from './TierEmblem';
import { TierGuideModal, TierProgressBar } from './TierGuideModal';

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
  const [friendlyTab, setFriendlyTab] = useState<'create' | 'join'>(
    initialRoomCode && initialJoinMode === 'friendly' ? 'join' : 'create',
  );
  const [friendlyTurnTimer, setFriendlyTurnTimer] = useState<FriendlyTurnTimerSeconds>(
    DEFAULT_FRIENDLY_TURN_TIMER_SECONDS,
  );
  const [friendlyCode, setFriendlyCode] = useState(() =>
    initialJoinMode === 'friendly' ? sanitizeRoomCode(initialRoomCode) : '',
  );
  const [friendlyInvitePreview, setFriendlyInvitePreview] =
    useState<FriendlyRoomInvitePreview | null>(null);
  const [isLoadingInvitePreview, setIsLoadingInvitePreview] = useState(false);

  // Tier 3: Offline Chip Board accordion — collapsed by default (opens only for explicit offline invite)
  const [isOfflineOpen, setIsOfflineOpen] = useState(
    Boolean(initialRoomCode && initialJoinMode === 'offline'),
  );
  const [offlineTab, setOfflineTab] = useState<'create' | 'join'>(
    initialRoomCode && initialJoinMode === 'offline' ? 'join' : 'create',
  );
  const [offlineCode, setOfflineCode] = useState(() =>
    initialJoinMode === 'offline' ? sanitizeRoomCode(initialRoomCode) : '',
  );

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

  const isComposingFriendlyRef = useRef(false);
  const isComposingOfflineRef = useRef(false);

  const normalizedFriendlyCode = sanitizeRoomCode(friendlyCode);
  const normalizedOfflineCode = sanitizeRoomCode(offlineCode);
  const isFromFriendlyInviteLink = Boolean(
    initialRoomCode &&
      initialJoinMode === 'friendly' &&
      normalizedFriendlyCode === sanitizeRoomCode(initialRoomCode),
  );
  const effectiveNickname = myProfile?.nickname?.trim() ?? '';

  // Live preview of invited/entered Friendly room's turn timer & occupancy (ranked/offline strictly hidden)
  useEffect(() => {
    if (!isSupabaseConfigured || friendlyTab !== 'join' || normalizedFriendlyCode.length !== 6) {
      setFriendlyInvitePreview(null);
      setIsLoadingInvitePreview(false);
      return;
    }

    let cancelled = false;
    setIsLoadingInvitePreview(true);

    const timer = window.setTimeout(() => {
      void fetchFriendlyRoomInvitePreview(normalizedFriendlyCode)
        .then((preview) => {
          if (!cancelled) {
            setFriendlyInvitePreview(preview);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setFriendlyInvitePreview(null);
          }
        })
        .finally(() => {
          if (!cancelled) {
            setIsLoadingInvitePreview(false);
          }
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [friendlyTab, normalizedFriendlyCode]);
  const hasActiveRankedLock = Boolean(activeRankedRoom?.has_active_room && activeRankedRoom.room_id);
  const rankedGamesPlayed = myProfile?.games_played ?? 0;
  const beginnerShieldRemaining = Math.max(0, 3 - rankedGamesPlayed);

  const cooldownUntilMs = rankedCooldownUntil ? new Date(rankedCooldownUntil).getTime() : 0;
  const cooldownRemainingSec =
    Number.isFinite(cooldownUntilMs) && cooldownUntilMs > 0
      ? Math.max(0, Math.ceil((cooldownUntilMs - (cooldownTickNowMs + serverClockOffsetMs)) / 1000))
      : 0;
  const isRankedCooldownActive = cooldownRemainingSec > 0;

  // Live 1-second countdown ticker while early-forfeit cooldown is active; auto-stops at 0s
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
  const standingDisplay = formatRankedStandingLabel(myRankedStanding);

  const runActionWithNickname = (action: PendingAction, nick: string) => {
    switch (action.type) {
      case 'ranked':
        void onJoinRankedQueue(nick);
        break;
      case 'create_friendly':
        void onCreateRoom(nick, 'online', action.turnTimerSeconds);
        break;
      case 'join_friendly':
        setFriendlyCode(action.code);
        void onJoinRoom(action.code, nick, 'friendly');
        break;
      case 'create_offline':
        void onCreateRoom(nick, 'offline');
        break;
      case 'join_offline':
        setOfflineCode(action.code);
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

  const handleFriendlyJoinSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleanCode = sanitizeRoomCode(friendlyCode);
    if (cleanCode.length !== 6) return;
    ensureNickAndRun({ type: 'join_friendly', code: cleanCode });
  };

  const handleOfflineJoinSubmit = (e: FormEvent) => {
    e.preventDefault();
    const cleanCode = sanitizeRoomCode(offlineCode);
    if (cleanCode.length !== 6) return;
    ensureNickAndRun({ type: 'join_offline', code: cleanCode });
  };

  const handleFriendlyPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text');
    if (!pasted) return;
    e.preventDefault();
    isComposingFriendlyRef.current = false;
    setFriendlyCode(sanitizeRoomCode(pasted));
  };

  const handleOfflinePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text');
    if (!pasted) return;
    e.preventDefault();
    isComposingOfflineRef.current = false;
    setOfflineCode(sanitizeRoomCode(pasted));
  };

  return (
    <div className="min-h-dvh flex flex-col px-3.5 pt-3.5 pb-[calc(4.25rem+env(safe-area-inset-bottom))] md:pb-8 max-w-md mx-auto gap-3">
      {/* Compact Brand Header — Pocket Arena */}
      <header className="flex items-center justify-between gap-2 px-0.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-10 h-10 rounded-2xl bg-gradient-to-br from-emerald-800/90 to-slate-900 border border-amber-400/45 shadow-md shadow-emerald-950/60 flex items-center justify-center shrink-0">
            <Spade className="w-5 h-5 text-amber-400 fill-amber-400/20" />
          </div>
          <div className="min-w-0">
            <div className="flex items-baseline gap-1.5">
              <h1 className="text-lg sm:text-xl font-black tracking-tight text-slate-50 leading-none">
                {APP_NAME}
              </h1>
              <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-amber-300/80">
                {APP_NAME_EN}
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-0.5 truncate">{APP_SUBTITLE}</p>
          </div>
        </div>
        <SoundToggleButton variant="pill" />
      </header>

      {/* Top Profile Bar: Clickable TierEmblem (+ Guide), Nickname, Exact LP, Promotion Gauge & Quick Nav */}
      <section className="rounded-2xl bg-slate-900/90 border border-amber-500/35 px-3 py-2.5 space-y-2 shadow-md shadow-black/40">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setIsTierGuideOpen(true)}
              title="트럼프 티어 LP 기준표 보기"
              className="relative focus:outline-none active:scale-95 touch-manipulation shrink-0"
            >
              <TierEmblem lp={myProfile?.lp ?? 1000} size="sm" />
              <span className="absolute -bottom-1 -right-1 w-3.5 h-3.5 rounded-full bg-slate-950 border border-amber-400/75 text-amber-300 flex items-center justify-center shadow">
                <HelpCircle className="w-2.5 h-2.5" />
              </span>
            </button>

            <div className="min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-xs sm:text-sm font-extrabold text-slate-100 truncate">
                  {myProfile ? myProfile.nickname : '닉네임 미설정'}
                </span>
                <button
                  type="button"
                  disabled={!isSupabaseConfigured}
                  onClick={handleOpenNicknameModal}
                  className={`inline-flex items-center gap-0.5 px-2 py-0.5 rounded-lg border text-[10px] font-bold active:scale-95 disabled:opacity-40 touch-manipulation transition shrink-0 ${
                    myProfile
                      ? 'bg-slate-800/90 border-slate-700 text-slate-200 hover:border-amber-400/60'
                      : 'bg-amber-400/20 border-amber-400/60 text-amber-200 hover:bg-amber-400/30'
                  }`}
                >
                  <Pencil className="w-2.5 h-2.5" />
                  <span>{myProfile ? '변경' : '설정'}</span>
                </button>
              </div>
              <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                <span className="text-[11px] text-slate-400 truncate">
                  {myProfile ? (
                    <>
                      {myProfile.games_played}전 {myProfile.first_place_count}승 · Top3{' '}
                      {myProfile.top3_count}
                    </>
                  ) : (
                    '최초 닉네임 설정 시 1,000 LP 지급'
                  )}
                </span>
                {equippedBadgeRow && (
                  <BadgeMiniPill
                    badgeId={equippedBadgeRow.badge_id}
                    metadata={equippedBadgeRow.metadata}
                    size="xs"
                    nowMs={nowMs}
                  />
                )}
              </div>
            </div>
          </div>

          <div className="text-right shrink-0 space-y-1">
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-xl bg-amber-400/15 border border-amber-400/45 text-xs font-mono font-extrabold text-amber-300">
              {(myProfile?.lp ?? 1000).toLocaleString()} LP
            </span>
            <div className="flex items-center justify-end gap-1 text-[9.5px] font-bold text-indigo-200">
              <Eye className="w-2.5 h-2.5 text-indigo-300" />
              <span>신의 시선 {syncedStoredTickets ?? myProfile?.god_eye_tickets ?? 0}장</span>
            </div>
          </div>
        </div>

        {/* Overall Standing & Top % Summary + Next-Tier Promotion Gauge */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            {standingDisplay.isRanked ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-emerald-500/15 border border-emerald-400/45 text-[10.5px] font-extrabold text-emerald-200">
                <Trophy className="w-3 h-3 text-amber-300 shrink-0" />
                <span>{standingDisplay.text}</span>
              </span>
            ) : (
              <span className="text-[10.5px] font-medium text-slate-400">
                {standingDisplay.text}
              </span>
            )}
          </div>
          <TierProgressBar lp={myProfile?.lp ?? 1000} />
        </div>

        {/* Account Status Strip: Guest Link CTA OR Verified Permanent Member Badge + Safe Sign-Out */}
        {isSupabaseConfigured && (
          authState.isGuest ? (
            <div className="flex items-center justify-between gap-1.5 pt-1 border-t border-slate-800/70">
              <button
                type="button"
                onClick={() => onOpenAccountLink('link')}
                className="flex-1 min-h-[32px] px-2.5 py-1 rounded-xl bg-amber-400/12 hover:bg-amber-400/20 border border-amber-400/40 text-[10.5px] font-extrabold text-amber-200 flex items-center justify-center gap-1.5 active:scale-[0.99] touch-manipulation transition"
              >
                <Link2 className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                <span className="truncate">임시 게스트 · 연동하고 #태그 없애기</span>
              </button>
              {!myProfile && (
                <button
                  type="button"
                  onClick={() => onOpenAccountLink('signin')}
                  className="min-h-[32px] px-2.5 py-1 rounded-xl bg-slate-950/85 hover:bg-slate-800 border border-slate-700 text-[10px] font-bold text-slate-300 whitespace-nowrap active:scale-[0.98] touch-manipulation transition shrink-0"
                >
                  기존 기록 불러오기
                </button>
              )}
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-800/70">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-emerald-500/15 border border-emerald-400/45 text-[10.5px] font-extrabold text-emerald-200">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
                <span>고정 멤버 · {formatProviderLabel(authState.linkedProvider)}</span>
              </span>
              <button
                type="button"
                disabled={isBusy || hasActiveRankedLock}
                onClick={() => {
                  if (window.confirm('로그아웃하시겠습니까? 다시 소셜 로그인하면 기록을 그대로 이어서 플레이할 수 있습니다.')) {
                    void onSignOut();
                  }
                }}
                title={hasActiveRankedLock ? '진행 중인 랭크 게임이 끝난 뒤 로그아웃할 수 있습니다' : '로그아웃'}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-slate-950/85 hover:bg-slate-800 border border-slate-700/90 text-[10.5px] font-bold text-slate-300 hover:text-slate-100 disabled:opacity-40 active:scale-[0.98] touch-manipulation transition shrink-0"
              >
                <LogOut className="w-3 h-3 shrink-0" />
                <span>로그아웃</span>
              </button>
            </div>
          )
        )}

        {/* Quick Access Buttons: Top 100 Leaderboard, Official Badge Collection & Recent Matches (God's Eye) */}
        <div className="grid grid-cols-3 gap-1.5 pt-1 border-t border-slate-800/80">
          <button
            type="button"
            disabled={!isSupabaseConfigured}
            onClick={() => setIsLeaderboardOpen(true)}
            className="min-h-[36px] px-2 py-1.5 rounded-xl bg-slate-950/80 hover:bg-slate-800/90 border border-amber-400/35 text-[10.5px] sm:text-[11px] font-extrabold text-amber-200 flex items-center justify-center gap-1 active:scale-[0.98] disabled:opacity-40 touch-manipulation transition"
          >
            <Trophy className="w-3.5 h-3.5 text-amber-300 shrink-0" />
            <span className="truncate">Top 100</span>
          </button>
          <button
            type="button"
            disabled={!isSupabaseConfigured}
            onClick={() => setIsBadgeCollectionOpen(true)}
            className="min-h-[36px] px-2 py-1.5 rounded-xl bg-slate-950/80 hover:bg-slate-800/90 border border-purple-400/35 text-[10.5px] sm:text-[11px] font-extrabold text-purple-200 flex items-center justify-center gap-1 active:scale-[0.98] disabled:opacity-40 touch-manipulation transition"
          >
            <Award className="w-3.5 h-3.5 text-purple-300 shrink-0" />
            <span className="truncate">훈장 ({unlockedBadgeCount}/18)</span>
          </button>
          <button
            type="button"
            disabled={!isSupabaseConfigured}
            onClick={() => setIsRecentMatchesOpen(true)}
            className="min-h-[36px] px-2 py-1.5 rounded-xl bg-slate-950/80 hover:bg-slate-800/90 border border-cyan-400/40 text-[10.5px] sm:text-[11px] font-extrabold text-cyan-200 flex items-center justify-center gap-1 active:scale-[0.98] disabled:opacity-40 touch-manipulation transition"
          >
            <ScrollText className="w-3.5 h-3.5 text-cyan-300 shrink-0" />
            <span className="truncate">최근 전적</span>
          </button>
        </div>
      </section>

      {/* Env Warning */}
      {!isSupabaseConfigured && (
        <div className="rounded-2xl border border-amber-500/40 bg-amber-950/40 p-3.5 text-xs text-amber-200 leading-relaxed">
          <div className="flex items-center gap-2 font-semibold text-amber-300 mb-1">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>Supabase 환경 변수 설정 필요</span>
          </div>
          <p>
            프로젝트 루트에{' '}
            <code className="px-1 py-0.5 rounded bg-slate-900 text-amber-300">.env</code> 파일을
            만들고 <code className="px-1 py-0.5 rounded bg-slate-900">VITE_SUPABASE_URL</code>과{' '}
            <code className="px-1 py-0.5 rounded bg-slate-900">VITE_SUPABASE_ANON_KEY</code>를
            입력한 뒤 개발 서버를 다시 시작해 주세요.
          </p>
        </div>
      )}

      {/* Global Error Feedback */}
      {error && (
        <div className="rounded-2xl bg-rose-950/75 border border-rose-500/45 px-3.5 py-2.5 text-xs text-rose-200 leading-snug">
          {error}
        </div>
      )}

      {/* ================================================================= */}
      {/* TIER 1 (Main Hero Card): 공식 랭크전                              */}
      {/* ================================================================= */}
      <section className="rounded-3xl bg-gradient-to-br from-emerald-950/90 via-slate-900/95 to-amber-950/60 border border-amber-400/55 p-4 shadow-xl shadow-black/50 space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-9 h-9 rounded-2xl bg-gradient-to-br from-amber-400/25 to-emerald-500/20 border border-amber-400/50 flex items-center justify-center shrink-0">
              <Trophy className="w-5 h-5 text-amber-300" />
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <h2 className="text-base font-black text-slate-50 leading-tight">공식 랭크전</h2>
                <span className="px-1.5 py-0.5 rounded-md bg-amber-400/20 border border-amber-400/45 text-[10px] font-extrabold text-amber-300">
                  {MODE_LABELS.ranked}
                </span>
              </div>
              <p className="text-[11px] text-slate-300/95 mt-0.5 leading-snug">
                6명이 모여 실력을 겨루고 LP와 공식 훈장을 획득합니다.
              </p>
            </div>
          </div>
        </div>

        {/* Tier 1 Feature Badges */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/40 text-[10px] font-bold text-emerald-200">
            6인 자동 매칭
          </span>
          <span className="px-2 py-0.5 rounded-full bg-amber-400/20 border border-amber-400/50 text-[10px] font-extrabold text-amber-200">
            LP·훈장 반영
          </span>
          <span className="px-2 py-0.5 rounded-full bg-slate-900/80 border border-emerald-600/40 text-[10px] font-bold text-slate-200">
            25초 타이머
          </span>
        </div>

        {/* Beginner 3-Game Shield Mint Badge (shown ONLY when ranked games < 3) */}
        {beginnerShieldRemaining > 0 && (
          <div className="rounded-2xl bg-teal-500/15 border border-teal-400/50 px-3 py-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <ShieldCheck className="w-4 h-4 text-teal-300 shrink-0" />
              <span className="text-[11px] font-extrabold text-teal-200 truncate">
                초심자 보호막 적용 중 · 남은 판수 {beginnerShieldRemaining}/3
              </span>
            </div>
            <span className="text-[9.5px] font-bold text-teal-300/90 shrink-0">LP 하락 방어</span>
          </div>
        )}

        {/* Active Ranked Match Rejoin & Forfeit Banner OR Official Ranked Matchmaking CTA */}
        {hasActiveRankedLock ? (
          <div className="rounded-2xl bg-slate-950/80 border border-amber-400/55 p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-extrabold text-amber-300 min-w-0">
                <Shield className="w-4 h-4 shrink-0" />
                <span className="truncate">진행 중인 공식 랭크전이 있습니다</span>
              </div>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-lg bg-slate-900 border border-amber-400/40 text-amber-200 shrink-0 whitespace-nowrap">
                {typeof activeRankedRoom?.alive_count === 'number' && activeRankedRoom.alive_count > 0
                  ? `생존 ${activeRankedRoom.alive_count}명 · 예상 ${activeRankedRoom.current_expected_rank ?? activeRankedRoom.alive_count}위`
                  : '진행 중'}
              </span>
            </div>
            <p className="text-[11px] text-slate-300 leading-snug">
              현재 경기에 복귀하거나 기권 정산을 완료해야 새 공식 랭크전에 입장할 수 있습니다.
            </p>
            <div className="flex items-stretch gap-2">
              <button
                type="button"
                disabled={isBusy || !isSupabaseConfigured}
                onClick={() => void onRejoinActiveRankedRoom()}
                className="flex-1 min-h-[46px] py-2.5 px-3 rounded-2xl font-extrabold text-xs sm:text-sm flex items-center justify-center gap-1.5 bg-gradient-to-r from-amber-500 to-amber-400 hover:from-amber-400 hover:to-amber-300 text-slate-950 shadow-lg shadow-amber-950/60 active:scale-[0.99] disabled:opacity-45 touch-manipulation transition whitespace-nowrap"
              >
                <RotateCcw className="w-4 h-4 shrink-0" />
                <span>{isBusy ? '복귀 중...' : '진행 중인 랭크전 복귀하기'}</span>
              </button>
              <button
                type="button"
                disabled={isBusy || !isSupabaseConfigured}
                onClick={() => setIsLobbyForfeitModalOpen(true)}
                className="min-h-[46px] px-3.5 rounded-2xl font-bold text-xs sm:text-sm bg-rose-950/75 hover:bg-rose-900/80 border border-rose-500/45 text-rose-200 active:scale-[0.98] disabled:opacity-45 touch-manipulation transition shrink-0 whitespace-nowrap"
              >
                기권하기
              </button>
            </div>
          </div>
        ) : isRankedCooldownActive ? (
          <div className="space-y-1.5">
            <button
              type="button"
              disabled
              className="w-full min-h-[48px] py-3 px-4 rounded-2xl bg-slate-900/90 border border-rose-500/45 text-rose-200 font-extrabold text-sm flex items-center justify-center gap-2 cursor-not-allowed opacity-90"
            >
              <Timer className="w-4 h-4 text-rose-400 shrink-0" />
              <span className="font-mono">
                조기 기권 제한 · {formatCooldownMMSS(cooldownRemainingSec)} 후 가능
              </span>
            </button>
            <p className="text-[10.5px] text-slate-400 text-center leading-snug">
              친선 · 연습방과 오프라인 칩 보드는 제한 없이 바로 이용할 수 있습니다.
            </p>
          </div>
        ) : (
          <button
            type="button"
            disabled={isBusy || rankedQueue.isSubmitting || !isSupabaseConfigured}
            onClick={() => ensureNickAndRun({ type: 'ranked' })}
            className="w-full min-h-[48px] py-3 px-4 rounded-2xl bg-gradient-to-r from-amber-500 via-amber-400 to-emerald-400 hover:from-amber-400 hover:to-emerald-300 text-slate-950 font-black text-sm sm:text-base shadow-lg shadow-amber-950/50 active:scale-[0.99] disabled:opacity-45 touch-manipulation transition flex items-center justify-between gap-2"
          >
            <span className="flex items-center gap-2">
              <Shield className="w-4 h-4 shrink-0" />
              <span>공식 랭크 매칭 시작</span>
            </span>
            <ArrowRight className="w-4 h-4 shrink-0" />
          </button>
        )}
      </section>

      {/* ================================================================= */}
      {/* TIER 2 (Sub Card): 친선 · 연습방                                  */}
      {/* ================================================================= */}
      <section className="rounded-3xl bg-slate-900/85 border border-slate-700/80 p-3.5 shadow-lg shadow-black/40 space-y-2.5">
        <div className="flex items-start gap-2.5">
          <span className="w-8 h-8 rounded-xl bg-slate-800 border border-slate-700 flex items-center justify-center shrink-0 mt-0.5">
            <Users className="w-4 h-4 text-slate-300" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm sm:text-base font-extrabold text-slate-100 leading-tight">
              친선 · 연습방
            </h2>
            <p className="text-[11px] text-slate-400 mt-0.5 leading-snug">
              친구를 초대하거나, 혼자 방을 만들어 AI 봇과 6-Max를 연습하세요.
            </p>
          </div>
        </div>

        {/* Tier 2 Badges (Calm Gray LP-Exempt Contrast + AI Bot Invite Highlight) */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="px-2 py-0.5 rounded-full bg-slate-800/90 border border-slate-700 text-[10px] font-semibold text-slate-300">
            2~6인
          </span>
          <span className="px-2 py-0.5 rounded-full bg-slate-800/90 border border-slate-700 text-[10px] font-semibold text-slate-300">
            코드 초대
          </span>
          <span className="px-2 py-0.5 rounded-full bg-sky-500/15 border border-sky-400/45 text-[10px] font-bold text-sky-200">
            AI 봇 초대 가능
          </span>
          <span className="px-2 py-0.5 rounded-full bg-slate-800/95 border border-slate-600/80 text-[10px] font-bold text-slate-400">
            LP 미반영
          </span>
        </div>

        {/* Action Switch: Create Friendly Room vs Join by 6-Char Code */}
        <div className="grid grid-cols-2 gap-1 p-1 rounded-2xl bg-slate-950/80 border border-slate-800">
          <button
            type="button"
            onClick={() => {
              setFriendlyTab('create');
              onClearError();
            }}
            className={`min-h-[38px] flex items-center justify-center gap-1.5 rounded-xl text-xs font-bold touch-manipulation transition ${
              friendlyTab === 'create'
                ? 'bg-slate-700 text-white shadow'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <PlusCircle className="w-3.5 h-3.5" />
            <span>방 만들기</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setFriendlyTab('join');
              onClearError();
            }}
            className={`min-h-[38px] flex items-center justify-center gap-1.5 rounded-xl text-xs font-bold touch-manipulation transition ${
              friendlyTab === 'join'
                ? 'bg-slate-700 text-white shadow'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <LogIn className="w-3.5 h-3.5" />
            <span>방 코드 입장</span>
          </button>
        </div>

        {friendlyTab === 'create' ? (
          <div className="space-y-2.5">
            {/* Friendly-Only Turn Timer Selector (25s / 45s Default / 60s) */}
            <div className="rounded-2xl bg-slate-950/75 border border-slate-800/90 p-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2 px-0.5">
                <span className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-200">
                  <Timer className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                  <span>턴 제한 시간</span>
                </span>
                <span className="text-[10px] font-semibold text-slate-400">
                  대기실에서도 변경 가능
                </span>
              </div>
              <div
                className="grid grid-cols-3 gap-1.5"
                role="radiogroup"
                aria-label="친선전 턴 제한 시간"
              >
                {FRIENDLY_TURN_TIMER_OPTION_META.map((opt) => {
                  const isSelected = friendlyTurnTimer === opt.seconds;
                  return (
                    <button
                      key={opt.seconds}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      disabled={isBusy}
                      onClick={() => setFriendlyTurnTimer(opt.seconds)}
                      className={`min-h-[40px] px-1.5 py-1.5 rounded-xl border text-[11px] sm:text-xs font-extrabold whitespace-nowrap active:scale-[0.98] disabled:opacity-50 touch-manipulation transition ${
                        isSelected
                          ? 'bg-emerald-500/20 border-emerald-400/75 text-emerald-100 shadow-sm shadow-emerald-950/60'
                          : 'bg-slate-900/90 border-slate-700/80 text-slate-300 hover:border-slate-500'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <button
              type="button"
              disabled={isBusy || !isSupabaseConfigured}
              onClick={() =>
                ensureNickAndRun({
                  type: 'create_friendly',
                  turnTimerSeconds: friendlyTurnTimer,
                })
              }
              className="w-full min-h-[44px] py-2.5 rounded-2xl font-bold text-sm bg-emerald-700 hover:bg-emerald-600 text-white shadow-md shadow-emerald-950/50 active:scale-[0.99] disabled:opacity-45 touch-manipulation transition"
            >
              {isBusy ? '연결 중...' : `친선방 만들기 (${formatTurnTimerLabel(friendlyTurnTimer)})`}
            </button>
            <p className="text-[11px] text-slate-400 px-0.5 leading-snug">
              혼자 방을 만든 뒤 대기실에서 AI 봇을 초대해 바로 연습할 수 있어요.
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {/* Friendly Invite / Code Preview Banner showing current turn timer setting */}
            {friendlyInvitePreview ? (
              <div className="rounded-2xl bg-emerald-950/45 border border-emerald-600/45 px-3 py-2 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] font-extrabold text-emerald-200 truncate">
                      {isFromFriendlyInviteLink ? '친선방 초대' : '친선방 확인됨'}
                    </span>
                    <span className="text-[10px] font-mono font-bold text-slate-300 shrink-0">
                      {friendlyInvitePreview.status === 'waiting'
                        ? `대기 중 · ${friendlyInvitePreview.player_count}/${friendlyInvitePreview.max_players}명`
                        : friendlyInvitePreview.status === 'playing'
                          ? '이미 시작됨'
                          : '종료된 방'}
                    </span>
                  </div>
                </div>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/45 text-[10.5px] font-extrabold text-amber-200 whitespace-nowrap shrink-0">
                  <Timer className="w-3 h-3 text-amber-300 shrink-0" />
                  <span>
                    {formatTurnTimerLabel(friendlyInvitePreview.turn_timer_seconds)}
                    {getFriendlyTurnTimerMeta(friendlyInvitePreview.turn_timer_seconds)?.tag
                      ? ` · ${getFriendlyTurnTimerMeta(friendlyInvitePreview.turn_timer_seconds)?.tag}`
                      : ''}
                  </span>
                </span>
              </div>
            ) : isFromFriendlyInviteLink && isLoadingInvitePreview ? (
              <div className="rounded-2xl bg-slate-950/70 border border-slate-800 px-3 py-2 text-[11px] text-slate-400">
                초대받은 친선방의 턴 시간 설정을 확인 중...
              </div>
            ) : null}

            <form onSubmit={handleFriendlyJoinSubmit} className="flex items-stretch gap-2">
              <input
                type="text"
                inputMode="text"
                autoCapitalize="characters"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                value={friendlyCode}
                onCompositionStart={() => {
                  isComposingFriendlyRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  isComposingFriendlyRef.current = false;
                  setFriendlyCode(sanitizeRoomCode(e.currentTarget.value));
                }}
                onChange={(e) => {
                  const val = e.target.value;
                  if (isComposingFriendlyRef.current) {
                    setFriendlyCode(val);
                  } else {
                    setFriendlyCode(sanitizeRoomCode(val));
                  }
                }}
                onPaste={handleFriendlyPaste}
                maxLength={6}
                placeholder="방 코드 6자리"
                aria-label="친선방 코드 6자리"
                className="flex-1 min-w-0 rounded-2xl bg-slate-950/90 border border-slate-700/80 px-3 py-2.5 text-center text-base font-mono font-bold uppercase tracking-[0.22em] text-amber-300 placeholder:text-slate-500 placeholder:normal-case placeholder:tracking-normal placeholder:font-sans placeholder:text-xs focus:outline-none focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20"
              />
              <button
                type="submit"
                disabled={isBusy || !isSupabaseConfigured || normalizedFriendlyCode.length !== 6}
                className="min-h-[44px] px-4 rounded-2xl font-bold text-sm bg-emerald-700 hover:bg-emerald-600 text-white shadow-md shadow-emerald-950/50 active:scale-[0.98] disabled:opacity-40 disabled:pointer-events-none touch-manipulation transition shrink-0"
              >
                입장
              </button>
            </form>
          </div>
        )}
      </section>

      {/* ================================================================= */}
      {/* TIER 3 (Bottom Collapsible Accordion): 오프라인 칩 보드           */}
      {/* ================================================================= */}
      <section className="rounded-2xl bg-slate-900/65 border border-slate-800/90 overflow-hidden">
        <button
          type="button"
          onClick={() => setIsOfflineOpen((prev) => !prev)}
          aria-expanded={isOfflineOpen}
          className="w-full px-3.5 py-3 text-left flex items-center justify-between gap-2 hover:bg-slate-900/90 active:bg-slate-900 touch-manipulation transition"
        >
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-bold text-slate-200">
                <Coins className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span>오프라인 칩 보드</span>
              </span>
              <div className="flex items-center gap-1 flex-wrap">
                <span className="px-1.5 py-0.5 rounded-full bg-emerald-950/70 border border-emerald-700/50 text-[9px] font-semibold text-emerald-300">
                  실물 카드용
                </span>
                <span className="px-1.5 py-0.5 rounded-full bg-slate-800/90 border border-slate-700 text-[9px] font-semibold text-slate-400">
                  타이머 없음
                </span>
                <span className="px-1.5 py-0.5 rounded-full bg-slate-800/90 border border-slate-700 text-[9px] font-semibold text-slate-400">
                  LP 미반영
                </span>
              </div>
            </div>
            <p className="text-[11px] text-slate-400 leading-snug">
              실제 카드로 모여서 칠 때 칩 계산과 블라인드만 대신 관리합니다.
            </p>
          </div>

          <ChevronDown
            className={`w-4 h-4 text-slate-400 shrink-0 transition-transform duration-200 ${
              isOfflineOpen ? 'rotate-180' : ''
            }`}
          />
        </button>

        {isOfflineOpen && (
          <div className="border-t border-slate-800/80 bg-slate-950/45 px-3.5 py-3 space-y-2.5">
            <div className="grid grid-cols-2 gap-1 p-1 rounded-2xl bg-slate-950/80 border border-slate-800">
              <button
                type="button"
                onClick={() => {
                  setOfflineTab('create');
                  onClearError();
                }}
                className={`min-h-[36px] flex items-center justify-center gap-1 rounded-xl text-xs font-bold touch-manipulation transition ${
                  offlineTab === 'create'
                    ? 'bg-emerald-800/80 text-emerald-50 shadow'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <PlusCircle className="w-3.5 h-3.5" />
                <span>보드 방 만들기</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setOfflineTab('join');
                  onClearError();
                }}
                className={`min-h-[36px] flex items-center justify-center gap-1 rounded-xl text-xs font-bold touch-manipulation transition ${
                  offlineTab === 'join'
                    ? 'bg-emerald-800/80 text-emerald-50 shadow'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <LogIn className="w-3.5 h-3.5" />
                <span>코드 입장</span>
              </button>
            </div>

            {offlineTab === 'create' ? (
              <div className="space-y-2">
                <div className="text-[11px] text-slate-400 px-0.5">
                  2~8인 지원 · 1,000칩 시작 · 매 8핸드 블라인드 상승 · 카드 딜링 없음
                </div>
                <button
                  type="button"
                  disabled={isBusy || !isSupabaseConfigured}
                  onClick={() => ensureNickAndRun({ type: 'create_offline' })}
                  className="w-full min-h-[44px] py-2.5 rounded-2xl font-bold text-sm bg-emerald-800 hover:bg-emerald-700 border border-emerald-600/50 text-emerald-50 active:scale-[0.99] disabled:opacity-45 touch-manipulation transition"
                >
                  {isBusy ? '연결 중...' : '오프라인 보드 방 만들기'}
                </button>
              </div>
            ) : (
              <form onSubmit={handleOfflineJoinSubmit} className="flex items-stretch gap-2">
                <input
                  type="text"
                  inputMode="text"
                  autoCapitalize="characters"
                  autoCorrect="off"
                  autoComplete="off"
                  spellCheck={false}
                  value={offlineCode}
                  onCompositionStart={() => {
                    isComposingOfflineRef.current = true;
                  }}
                  onCompositionEnd={(e) => {
                    isComposingOfflineRef.current = false;
                    setOfflineCode(sanitizeRoomCode(e.currentTarget.value));
                  }}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (isComposingOfflineRef.current) {
                      setOfflineCode(val);
                    } else {
                      setOfflineCode(sanitizeRoomCode(val));
                    }
                  }}
                  onPaste={handleOfflinePaste}
                  maxLength={6}
                  placeholder="방 코드 6자리"
                  aria-label="오프라인 보드 방 코드 6자리"
                  className="flex-1 min-w-0 rounded-2xl bg-slate-950/90 border border-slate-700/80 px-3 py-2.5 text-center text-base font-mono font-bold uppercase tracking-[0.22em] text-amber-300 placeholder:text-slate-500 placeholder:normal-case placeholder:tracking-normal placeholder:font-sans placeholder:text-xs focus:outline-none focus:border-emerald-400 focus:ring-2 focus:ring-emerald-400/20"
                />
                <button
                  type="submit"
                  disabled={isBusy || !isSupabaseConfigured || normalizedOfflineCode.length !== 6}
                  className="min-h-[44px] px-4 rounded-2xl font-bold text-sm bg-emerald-800 hover:bg-emerald-700 border border-emerald-600/50 text-emerald-50 active:scale-[0.98] disabled:opacity-40 disabled:pointer-events-none touch-manipulation transition shrink-0"
                >
                  입장
                </button>
              </form>
            )}
          </div>
        )}
      </section>

      {/* Nickname Setup / Edit Modal (Guest #tag vs Permanent Pure Nickname) */}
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

      {/* 6-Max Expanding Ranked Matchmaking Queue Overlay */}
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
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 pb-[calc(4rem+env(safe-area-inset-bottom))]"
          onClick={() => {
            if (!isBusy) setIsLobbyForfeitModalOpen(false);
          }}
          role="dialog"
          aria-modal="true"
          aria-labelledby="lobby-forfeit-modal-title"
        >
          <div
            className="w-full max-w-sm rounded-3xl bg-slate-900 border border-rose-500/45 p-5 shadow-2xl shadow-black/75 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-2xl bg-rose-500/15 border border-rose-500/35 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5 text-rose-400" />
                </div>
                <h2
                  id="lobby-forfeit-modal-title"
                  className="text-base font-extrabold text-slate-100"
                >
                  진행 중인 랭크전을 기권하시겠습니까?
                </h2>
              </div>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => setIsLobbyForfeitModalOpen(false)}
                aria-label="닫기"
                className="p-1.5 rounded-xl bg-slate-800/80 text-slate-400 hover:text-slate-200 disabled:opacity-40 touch-manipulation"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="bg-slate-950/75 border border-rose-500/25 rounded-2xl p-3.5 space-y-2">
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
              <p className="text-[11px] font-semibold text-amber-300/95 leading-snug pt-1.5 border-t border-slate-800/80">
                짧은 시간 내 반복 조기 기권 시 공식 랭크전 이용이 일시 제한됩니다.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => setIsLobbyForfeitModalOpen(false)}
                className="min-h-[46px] rounded-2xl bg-slate-800 border border-slate-700 text-slate-200 font-bold text-sm active:scale-[0.98] disabled:opacity-50 touch-manipulation transition"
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
                className="min-h-[46px] rounded-2xl bg-rose-600 hover:bg-rose-500 border border-rose-400/50 text-white font-extrabold text-sm shadow-lg shadow-rose-950/60 active:scale-[0.98] disabled:opacity-50 touch-manipulation transition"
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
        currentLp={myProfile?.lp ?? 1000}
        onClose={() => setIsTierGuideOpen(false)}
      />

      {/* Recent 10 Finished Matches & AI God's Eye Archive Modal */}
      <RecentMatchesModal
        isOpen={isRecentMatchesOpen}
        hasAuthSession={Boolean(authState.userId)}
        hasProfileNickname={Boolean(effectiveNickname)}
        fallbackTickets={syncedStoredTickets ?? myProfile?.god_eye_tickets ?? 0}
        serverClockOffsetMs={serverClockOffsetMs}
        myNickname={myProfile?.nickname ?? null}
        onStoredTicketsSynced={setSyncedStoredTickets}
        onOpenNicknameSetup={handleOpenNicknameModal}
        onClose={() => setIsRecentMatchesOpen(false)}
      />
    </div>
  );
}
