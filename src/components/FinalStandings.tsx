import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  Check,
  Crown,
  Eye,
  Flame,
  Ghost,
  HeartCrack,
  Link2,
  Loader2,
  LogOut,
  RotateCcw,
  Share2,
  Shield,
  ShieldCheck,
  Skull,
  Sparkles,
  Swords,
  Target,
  TrendingDown,
  TrendingUp,
  Trophy,
  Users,
  Volume2,
} from 'lucide-react';
import {
  BADGE_BY_ID,
  filterNewlyUnlockedBadgesForPlayer,
  RARITY_META,
} from '../constants/badges';
import { getRoomBadgeKind, MODE_LABELS } from '../constants/branding';
import type {
  HandSettlementRecord,
  Player,
  PlayerProfile,
  Room,
  SessionAward,
  SessionAwardId,
} from '../types/game';
import {
  type GodEyeAnalyzeResponse,
  type GodEyeQuota,
  QUOTA_EXHAUSTED_TOAST,
  extractQuotaPatchFromResponse,
  fetchMyGodEyeQuota,
  fetchMyRecentMatches,
  invokeAnalyzeGodEye,
  mapGodEyeErrorKo,
  resolveGodEyeEntryState,
} from '../lib/godEyeService';
import {
  formatRankedLpDelta,
  isLpFloorProtectedSnapshot,
  resolveRankedStandingsLpDisplay,
} from '../lib/rankedLp';
import { loadDeckColorMode } from '../lib/uiPrefs';
import { unlockGodEyeAudio } from '../utils/godEyeAudio';
import { playBadgeUnlock, playMatchWin } from '../utils/soundEngine';
import { BadgeIcon } from './BadgeIcon';
import { FriendlyShareCardModal } from './FriendlyShareCardModal';
import { GodEyeReportModal } from './GodEyeReportModal';
import { PlayingCard } from './PlayingCard';
import { SoundToggleButton } from './SoundToggleButton';
import { TierEmblem } from './TierEmblem';

interface FinalStandingsProps {
  room: Room;
  players: Player[];
  lastSettlement: HandSettlementRecord | null;
  myProfile: PlayerProfile | null;
  isGuest?: boolean;
  me: Player | null;
  isHost: boolean;
  isBusy: boolean;
  error?: string | null;
  chatHeaderButton?: ReactNode;
  onEquipBadge: (badgeId: string | null) => Promise<{ ok: boolean; error?: string }>;
  onOpenAccountLink?: () => void;
  onReturnToWaitingRoom: () => Promise<void>;
  onRestartGame: () => Promise<void>;
  onLeaveRoom: () => Promise<void>;
}

const LP_ANIMATION_DURATION_MS = 900;

function formatSignedDelta(delta: number): string {
  return delta > 0 ? `+${delta}` : `${delta}`;
}

function getAwardStyle(awardId: SessionAwardId) {
  switch (awardId) {
    case 'bluff_king':
      return {
        icon: Ghost,
        cardClass: 'bg-gradient-to-br from-purple-950/65 to-slate-950 border-purple-400/45',
        badgeClass: 'bg-purple-500/20 border-purple-400/50 text-purple-200',
        titleClass: 'text-purple-200',
      };
    case 'badbeat_king':
      return {
        icon: HeartCrack,
        cardClass: 'bg-gradient-to-br from-rose-950/65 to-slate-950 border-rose-400/45',
        badgeClass: 'bg-rose-500/20 border-rose-400/50 text-rose-200',
        titleClass: 'text-rose-200',
      };
    case 'hero_call_king':
      return {
        icon: Eye,
        cardClass: 'bg-gradient-to-br from-sky-950/65 to-slate-950 border-sky-400/45',
        badgeClass: 'bg-sky-500/20 border-sky-400/50 text-sky-200',
        titleClass: 'text-sky-200',
      };
    case 'god_intuition':
      return {
        icon: ShieldCheck,
        cardClass: 'bg-gradient-to-br from-indigo-950/65 to-slate-950 border-indigo-400/45',
        badgeClass: 'bg-indigo-500/20 border-indigo-400/50 text-indigo-200',
        titleClass: 'text-indigo-200',
      };
    case 'human_phoenix':
      return {
        icon: Flame,
        cardClass: 'bg-gradient-to-br from-amber-950/65 to-slate-950 border-amber-400/55',
        badgeClass: 'bg-amber-500/20 border-amber-400/55 text-amber-200',
        titleClass: 'text-amber-200',
      };
    case 'seven_two_maniac':
      return {
        icon: Skull,
        cardClass: 'bg-gradient-to-br from-fuchsia-950/65 to-slate-950 border-fuchsia-400/45',
        badgeClass: 'bg-fuchsia-500/20 border-fuchsia-400/50 text-fuchsia-200',
        titleClass: 'text-fuchsia-200',
      };
    case 'table_reaper':
      return {
        icon: Target,
        cardClass: 'bg-gradient-to-br from-red-950/65 to-slate-950 border-red-400/45',
        badgeClass: 'bg-red-500/20 border-red-400/50 text-red-200',
        titleClass: 'text-red-200',
      };
    case 'allin_beast':
      return {
        icon: Swords,
        cardClass: 'bg-gradient-to-br from-emerald-950/65 to-slate-950 border-emerald-400/45',
        badgeClass: 'bg-emerald-500/20 border-emerald-400/50 text-emerald-200',
        titleClass: 'text-emerald-200',
      };
    default:
      return {
        icon: Trophy,
        cardClass: 'bg-gradient-to-br from-amber-950/55 to-emerald-950/45 border-amber-400/50',
        badgeClass: 'bg-amber-400/20 border-amber-400/50 text-amber-200',
        titleClass: 'text-amber-200',
      };
  }
}

export function FinalStandings({
  room,
  players,
  lastSettlement,
  myProfile,
  isGuest = false,
  me,
  isHost,
  isBusy,
  error,
  chatHeaderButton,
  onEquipBadge,
  onOpenAccountLink,
  onReturnToWaitingRoom,
  onRestartGame,
  onLeaveRoom,
}: FinalStandingsProps) {
  const [equippingBadgeId, setEquippingBadgeId] = useState<string | null>(null);
  const [equipError, setEquipError] = useState<string | null>(null);
  const [isShareCardOpen, setIsShareCardOpen] = useState(false);

  // Step 4-3: AI God's Eye Result Entry State (Online Ranked & Friendly ONLY — ZERO Offline impact)
  const [godEyeQuota, setGodEyeQuota] = useState<GodEyeQuota | null>(null);
  const [godEyeRoomUnlocked, setGodEyeRoomUnlocked] = useState(false);
  const [godEyeValidHands, setGodEyeValidHands] = useState<number | null>(null);
  const [godEyeCanOpen, setGodEyeCanOpen] = useState<boolean>(room.hand_number >= 3);
  const [isOpeningGodEye, setIsOpeningGodEye] = useState(false);
  const [godEyeToast, setGodEyeToast] = useState<string | null>(null);
  const [godEyeReportResponse, setGodEyeReportResponse] = useState<GodEyeAnalyzeResponse | null>(
    null,
  );
  const [isGodEyeModalOpen, setIsGodEyeModalOpen] = useState(false);
  const godEyeAudioRef = useRef<HTMLAudioElement | null>(null);

  const ranked = [...players].sort((a, b) => {
    const rankA = a.finish_rank ?? 999;
    const rankB = b.finish_rank ?? 999;
    if (rankA !== rankB) return rankA - rankB;
    if (b.chips !== a.chips) return b.chips - a.chips;
    return a.seat_index - b.seat_index;
  });

  const champion = ranked[0];
  const isOnlineMode = room.game_mode === 'online';
  const isOfficialRanked = isOnlineMode && room.is_ranked;
  const isFriendlyOnline = isOnlineMode && !room.is_ranked;

  const friendlySessionAwards: SessionAward[] = isFriendlyOnline
    ? room.session_awards && room.session_awards.length > 0
      ? room.session_awards
      : champion
        ? [
            {
              awardId: 'chip_predator',
              title: '오늘의 칩 포식자',
              playerId: champion.id,
              nickname: champion.nickname,
              isBot: champion.is_bot,
              count: 1,
              detail: '최종 테이블 칩 선두',
            },
          ]
        : []
    : [];

  const myLpBefore = isOfficialRanked ? (me?.lp_before ?? null) : null;
  const myLpAfter = isOfficialRanked ? (me?.lp_after ?? null) : null;
  const myLpDelta = isOfficialRanked ? (me?.lp_delta ?? null) : null;
  const myBaseDelta = isOfficialRanked ? (me?.lp_base_delta ?? null) : null;
  const myEloDelta = isOfficialRanked ? (me?.lp_elo_delta ?? null) : null;
  const myShieldApplied = isOfficialRanked && Boolean(me?.lp_shield_applied);
  const myPreShieldLoss =
    myShieldApplied && myBaseDelta !== null
      ? Math.max(-35, Math.min(-2, myBaseDelta + (myEloDelta ?? 0)))
      : null;
  const hasMyLpSnapshot =
    isOfficialRanked && myLpBefore !== null && myLpAfter !== null && myLpDelta !== null;

  const [displayedLp, setDisplayedLp] = useState<number>(() => myLpBefore ?? myLpAfter ?? 1000);

  // Smooth ~0.9s ease-out count-up / count-down animation for official ranked LP changes
  useEffect(() => {
    if (!hasMyLpSnapshot || myLpBefore === null || myLpAfter === null) return;

    if (myLpBefore === myLpAfter) {
      setDisplayedLp(myLpAfter);
      return;
    }

    let rafId = 0;
    let startTs: number | null = null;
    setDisplayedLp(myLpBefore);

    const step = (ts: number) => {
      if (startTs === null) startTs = ts;
      const elapsed = ts - startTs;
      const progress = Math.min(1, elapsed / LP_ANIMATION_DURATION_MS);
      const eased = 1 - Math.pow(1 - progress, 3); // cubic ease-out
      const currentValue = Math.round(myLpBefore + (myLpAfter - myLpBefore) * eased);
      setDisplayedLp(currentValue);

      if (progress < 1) {
        rafId = window.requestAnimationFrame(step);
      }
    };

    rafId = window.requestAnimationFrame(step);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [hasMyLpSnapshot, myLpBefore, myLpAfter]);

  const myRank = me?.finish_rank ?? null;
  const isMyLpGain = hasMyLpSnapshot && (myLpDelta ?? 0) > 0;
  const isMyFloorProtected =
    hasMyLpSnapshot &&
    isLpFloorProtectedSnapshot(myRank, myLpBefore, myLpAfter, myEloDelta, myShieldApplied);
  const hasMyEloAdjustment = myEloDelta !== null && Math.abs(myEloDelta) >= 1 && myBaseDelta !== null;

  const newlyUnlockedBadgeDefs = isOfficialRanked
    ? filterNewlyUnlockedBadgesForPlayer(me?.newly_unlocked_badges ?? [], me)
        .map((id) => BADGE_BY_ID[id])
        .filter((def): def is NonNullable<typeof def> => Boolean(def))
    : [];
  const earnedGodEyeTicket = isOfficialRanked && Boolean(me?.earned_god_eye_ticket);
  const godEyeTicketCapped = isOfficialRanked && Boolean(me?.god_eye_ticket_capped);
  const myTicketCount =
    godEyeQuota?.stored_tickets ?? myProfile?.god_eye_tickets ?? (earnedGodEyeTicket ? 1 : 0);

  // Hydrate God's Eye quota & current room unlock / valid hand count strictly via Zero-Trust RPCs
  useEffect(() => {
    if (!isOnlineMode || !me || me.is_bot) return;
    let cancelled = false;

    void Promise.all([
      fetchMyGodEyeQuota().catch(() => null),
      fetchMyRecentMatches(10).catch(() => null),
    ]).then(([quotaRes, recentRes]) => {
      if (cancelled) return;
      if (quotaRes) {
        setGodEyeQuota(quotaRes);
      }
      const matchRow = recentRes?.find((m) => m.room_id === room.id) ?? null;
      if (matchRow) {
        setGodEyeRoomUnlocked(matchRow.is_unlocked);
        setGodEyeValidHands(matchRow.valid_hand_count);
        setGodEyeCanOpen(matchRow.can_open_god_eye);
      } else {
        const estimatedValid = room.hand_number;
        setGodEyeValidHands(estimatedValid);
        setGodEyeCanOpen(estimatedValid >= 3);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [isOnlineMode, room.id, room.hand_number, me?.id, me?.is_bot]);

  useEffect(() => {
    if (!godEyeToast) return;
    const t = window.setTimeout(() => setGodEyeToast(null), 4000);
    return () => window.clearTimeout(t);
  }, [godEyeToast]);

  const godEyeEntryState = resolveGodEyeEntryState({
    isUnlocked: godEyeRoomUnlocked,
    canOpen: godEyeCanOpen,
    validHandCount: godEyeValidHands,
    quota: godEyeQuota,
    fallbackTickets: myTicketCount,
  });

  const handleOpenGodEyeFromResult = async () => {
    if (!isOnlineMode || isOpeningGodEye) return;
    if (godEyeEntryState.disabled) return;
    if (godEyeEntryState.showExhaustedToastOnClick) {
      setGodEyeToast(QUOTA_EXHAUSTED_TOAST);
      return;
    }

    // Synchronously unlock shared HTMLAudioElement inside user tap for mobile autoplay
    godEyeAudioRef.current = unlockGodEyeAudio();

    setGodEyeToast(null);
    setIsOpeningGodEye(true);
    try {
      const res = await invokeAnalyzeGodEye(room.id, 'open');
      const quotaPatch = extractQuotaPatchFromResponse(res);
      if (quotaPatch) {
        setGodEyeQuota((prev) => ({
          daily_free_limit: quotaPatch.daily_free_limit ?? prev?.daily_free_limit ?? 2,
          daily_free_used: quotaPatch.daily_free_used ?? prev?.daily_free_used ?? 0,
          daily_free_remaining: quotaPatch.daily_free_remaining ?? prev?.daily_free_remaining ?? 0,
          stored_tickets: quotaPatch.stored_tickets ?? prev?.stored_tickets ?? myTicketCount,
          next_reset_at: quotaPatch.next_reset_at ?? prev?.next_reset_at ?? '',
        }));
      }

      if (!res.ok || !res.facts_json) {
        if (res.error === 'INSUFFICIENT_HANDS') {
          setGodEyeValidHands(res.valid_hand_count ?? 0);
          setGodEyeCanOpen(false);
        }
        setGodEyeToast(mapGodEyeErrorKo(res.error));
        return;
      }

      setGodEyeRoomUnlocked(true);
      setGodEyeCanOpen(true);
      setGodEyeReportResponse(res);
      setIsGodEyeModalOpen(true);
    } finally {
      setIsOpeningGodEye(false);
    }
  };

  // Play victory / badge unlock gold triad once per finished match
  const playedWinSoundKeyRef = useRef<string | null>(null);
  const playedBadgeSoundKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const isMyWin = Boolean(me && champion && me.id === champion.id);
    const hasNewBadges = newlyUnlockedBadgeDefs.length > 0;
    const matchKey = `${room.id}:${room.hand_number}`;

    let badgeTimer: number | undefined;

    if (isMyWin && playedWinSoundKeyRef.current !== matchKey) {
      playedWinSoundKeyRef.current = matchKey;
      playMatchWin();
      if (hasNewBadges && playedBadgeSoundKeyRef.current !== matchKey) {
        playedBadgeSoundKeyRef.current = matchKey;
        badgeTimer = window.setTimeout(() => playBadgeUnlock(), 420);
      }
    } else if (hasNewBadges && playedBadgeSoundKeyRef.current !== matchKey) {
      playedBadgeSoundKeyRef.current = matchKey;
      playBadgeUnlock();
    }

    return () => {
      if (badgeTimer !== undefined) window.clearTimeout(badgeTimer);
    };
  }, [room.id, room.hand_number, me?.id, champion?.id, newlyUnlockedBadgeDefs.length]);

  const handleQuickEquipBadge = async (badgeId: string) => {
    setEquipError(null);
    setEquippingBadgeId(badgeId);
    try {
      const res = await onEquipBadge(badgeId);
      if (!res.ok && res.error) {
        setEquipError(res.error);
      }
    } finally {
      setEquippingBadgeId(null);
    }
  };

  const forfeitBadge =
    isOnlineMode && room.finish_reason === 'forfeit_leave'
      ? {
          label: '기권승 (상대 이탈)',
          className:
            'bg-amber-500/20 border-amber-400/60 text-amber-200 shadow-sm shadow-amber-950/50',
        }
      : isOnlineMode && room.finish_reason === 'forfeit_afk'
        ? {
            label: '기권승 (상대 자리비움)',
            className:
              'bg-amber-500/20 border-amber-400/60 text-amber-200 shadow-sm shadow-amber-950/50',
          }
        : isOnlineMode && room.finish_reason === 'humans_eliminated'
          ? {
              label: '모든 플레이어 탈락으로 연습 게임이 종료되었습니다.',
              className: 'bg-sky-950/80 border-sky-400/55 text-sky-200',
            }
          : isOnlineMode && room.finish_reason === 'humans_left'
            ? {
                label: '모든 플레이어 퇴장으로 연습 게임이 종료되었습니다.',
                className: 'bg-slate-800/90 border-slate-600/70 text-slate-200',
              }
            : isOnlineMode && room.finish_reason === 'all_inactive'
              ? {
                  label: '전원 자리비움 종료 (보유 칩 순위)',
                  className: 'bg-slate-800/90 border-slate-600/70 text-slate-200',
                }
              : null;

  // Check if any rank is shared (relevant for friendly / offline simultaneous bust-outs)
  const rankCounts = new Map<number, number>();
  for (const p of ranked) {
    if (p.finish_rank !== null) {
      rankCounts.set(p.finish_rank, (rankCounts.get(p.finish_rank) ?? 0) + 1);
    }
  }

  return (
    <div className="h-screen-dynamic overflow-hidden flex flex-col max-w-md md:max-w-xl mx-auto px-3.5 pt-4 pb-[calc(3.75rem+env(safe-area-inset-bottom))] md:pb-6">
      {/* Compact Champion Header (shrink-0) */}
      <div className="relative shrink-0 text-center pb-3 overflow-visible">
        <div className="absolute top-0 right-0 flex items-center gap-1.5 overflow-visible">
          {chatHeaderButton}
          <SoundToggleButton variant="icon" />
        </div>
        <div className="inline-flex items-center justify-center w-12 h-12 rounded-full bg-amber-500/20 border-2 border-amber-400 shadow-lg shadow-amber-950/60 mb-2">
          <Trophy className="w-6 h-6 text-amber-300" />
        </div>

        <div className="flex items-center justify-center flex-wrap gap-1.5 text-[11px] font-bold tracking-wider text-emerald-400">
          {(() => {
            const badgeKind = getRoomBadgeKind(room.game_mode, room.is_ranked);
            const badgeClass =
              badgeKind === 'ranked'
                ? 'px-2 py-0.5 rounded-full bg-gradient-to-r from-amber-400/25 to-emerald-500/20 border border-amber-400/55 text-amber-200 text-[10px] font-extrabold'
                : badgeKind === 'friendly'
                  ? 'px-2 py-0.5 rounded-full bg-slate-800/95 border border-slate-700 text-slate-300 text-[10px] font-semibold tracking-normal'
                  : 'px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-semibold tracking-normal';
            return <span className={badgeClass}>{MODE_LABELS[badgeKind]}</span>;
          })()}
          <span>총 {room.hand_number}핸드</span>
        </div>

        <h1 className="text-xl sm:text-2xl font-extrabold text-amber-300 mt-1 leading-tight">
          {champion ? `${champion.nickname} 최종 우승!` : '게임 종료'}
        </h1>

        {forfeitBadge && (
          <div className="mt-1.5 flex justify-center">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[11px] font-extrabold ${forfeitBadge.className}`}
            >
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
              <span>{forfeitBadge.label}</span>
            </span>
          </div>
        )}
      </div>

      {/* Scrollable Center Body (never collides with Safe-Zone on 375x667) */}
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain space-y-3 pr-0.5 pb-1">
        {/* Official Ranked ONLY: Animated My LP Change Card (with Elo Breakdown & Beginner Shield) */}
        {isOfficialRanked && hasMyLpSnapshot && (
          <div
            className={`rounded-3xl border p-4 shadow-xl transition-all ${
              myShieldApplied
                ? 'bg-gradient-to-br from-teal-950/75 via-slate-900 to-slate-950 border-teal-400/60 shadow-teal-950/40'
                : isMyLpGain
                  ? 'bg-gradient-to-br from-emerald-950/85 via-slate-900 to-amber-950/55 border-amber-400/60 shadow-amber-950/40'
                  : 'bg-gradient-to-br from-rose-950/45 via-slate-900 to-slate-950 border-rose-500/40 shadow-black/50'
            }`}
          >
            <div className="flex items-center justify-between gap-2 mb-2">
              <div className="flex items-center gap-1.5 text-xs font-extrabold text-slate-200">
                {myShieldApplied ? (
                  <ShieldCheck className="w-4 h-4 shrink-0 text-teal-300" />
                ) : (
                  <Shield
                    className={`w-4 h-4 shrink-0 ${
                      isMyLpGain ? 'text-amber-300' : 'text-rose-400'
                    }`}
                  />
                )}
                <span>내 랭크 LP 변동</span>
                {myRank !== null && (
                  <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-lg bg-slate-950/75 border border-slate-700 text-slate-300">
                    최종 {myRank}위
                  </span>
                )}
              </div>

              {myShieldApplied ? (
                <div className="flex items-center gap-1.5 shrink-0">
                  {myPreShieldLoss !== null && (
                    <span className="text-[11px] font-mono font-bold text-rose-400/80 line-through">
                      {myPreShieldLoss} LP
                    </span>
                  )}
                  <span className="animate-lp-pop inline-flex items-center gap-1 px-2.5 py-1 rounded-xl text-[11px] font-extrabold border bg-teal-500/20 border-teal-400/65 text-teal-200">
                    <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                    <span>0 LP · 초심자 보호막 발동</span>
                  </span>
                </div>
              ) : (
                <span
                  className={`animate-lp-pop inline-flex items-center gap-1 px-2.5 py-1 rounded-xl text-xs font-mono font-black border ${
                    isMyLpGain
                      ? 'bg-emerald-500/20 border-emerald-400/60 text-emerald-200'
                      : 'bg-rose-500/15 border-rose-400/45 text-rose-300'
                  }`}
                >
                  {isMyLpGain ? (
                    <TrendingUp className="w-3.5 h-3.5" />
                  ) : (
                    <TrendingDown className="w-3.5 h-3.5" />
                  )}
                  <span>{formatRankedLpDelta(myLpDelta)}</span>
                </span>
              )}
            </div>

            <div className="flex items-baseline justify-between gap-2">
              <div className="flex items-baseline gap-1.5">
                <span
                  className={`text-3xl font-mono font-black tracking-tight tabular-nums ${
                    myShieldApplied
                      ? 'text-teal-200'
                      : isMyLpGain
                        ? 'text-amber-300'
                        : 'text-slate-100'
                  }`}
                >
                  {displayedLp.toLocaleString()}
                </span>
                <span className="text-xs font-bold text-slate-400">LP</span>
              </div>

              <div className="text-right">
                <div className="text-[11px] font-mono text-slate-400">
                  {myLpBefore.toLocaleString()} →{' '}
                  <strong
                    className={
                      myShieldApplied
                        ? 'text-teal-200'
                        : isMyLpGain
                          ? 'text-emerald-300'
                          : 'text-slate-200'
                    }
                  >
                    {myLpAfter.toLocaleString()}
                  </strong>
                </div>
                {isMyFloorProtected && (
                  <div className="inline-block mt-1 px-1.5 py-0.5 rounded bg-slate-800/90 border border-slate-700 text-[10px] font-semibold text-sky-300">
                    800 LP 하한 보호
                  </div>
                )}
              </div>
            </div>

            {/* Table-Avg Elo Adjustment Breakdown (shown when |eloDelta| >= 1) */}
            {hasMyEloAdjustment && myBaseDelta !== null && myEloDelta !== null && (
              <div className="mt-2 pt-2 border-t border-white/10 flex items-center justify-between gap-2 text-[11px]">
                <span className="text-slate-400">
                  기본{' '}
                  <strong className="font-mono text-slate-200">
                    {formatSignedDelta(myBaseDelta)}
                  </strong>{' '}
                  · {myEloDelta > 0 ? '상위 테이블 보정' : '하위 테이블 보정'}{' '}
                  <strong
                    className={`font-mono ${
                      myEloDelta > 0 ? 'text-emerald-300' : 'text-amber-300'
                    }`}
                  >
                    {formatSignedDelta(myEloDelta)}
                  </strong>
                </span>
                {myShieldApplied && (
                  <span className="text-[10px] font-bold text-teal-300 shrink-0">
                    보호막으로 감점 면제
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {/* Official Ranked ONLY: Daily First 1st-Place AI God-Eye Ticket Reward Alert */}
        {isOfficialRanked && (earnedGodEyeTicket || godEyeTicketCapped) && (
          <div className="rounded-2xl bg-gradient-to-r from-indigo-950/90 via-slate-900 to-amber-950/65 border border-indigo-400/60 p-3.5 shadow-lg shadow-indigo-950/40 flex items-center gap-3">
            <span className="w-10 h-10 rounded-2xl bg-indigo-500/25 border border-indigo-400/60 flex items-center justify-center shrink-0">
              <Eye className="w-5 h-5 text-amber-300" />
            </span>
            <div className="min-w-0">
              <div className="text-xs font-black text-amber-200 leading-snug">
                {earnedGodEyeTicket
                  ? `오늘의 첫 1위 보상! AI 신의 시선 티켓 +1 (보유 ${myTicketCount}장)`
                  : `오늘의 첫 1위 달성! AI 신의 시선 티켓 최대 보유 중 (${myTicketCount}/10장)`}
              </div>
            </div>
          </div>
        )}

        {/* Official Ranked ONLY: Newly Unlocked Official Badges Shimmering Card + One-Click Equip */}
        {isOfficialRanked && newlyUnlockedBadgeDefs.length > 0 && (
          <div className="rounded-3xl bg-gradient-to-br from-amber-950/75 via-slate-900 to-purple-950/65 border border-amber-400/70 p-3.5 shadow-xl shadow-amber-950/40 space-y-2.5">
            <div className="flex items-center gap-1.5 text-xs font-black text-amber-300">
              <Sparkles className="w-4 h-4 text-amber-300 animate-pulse shrink-0" />
              <span>신규 공식 훈장 해금! ({newlyUnlockedBadgeDefs.length}개)</span>
            </div>

            {equipError && (
              <div className="rounded-xl bg-rose-950/75 border border-rose-500/45 px-2.5 py-1.5 text-[11px] text-rose-200">
                {equipError}
              </div>
            )}

            <div className="space-y-2">
              {newlyUnlockedBadgeDefs.map((def) => {
                const rarity = RARITY_META[def.rarity];
                const isEquipped = myProfile?.equipped_badge_id === def.id;

                return (
                  <div
                    key={def.id}
                    style={{
                      background: def.theme.cardBg,
                      borderColor: def.theme.pillBorder,
                      boxShadow: `0 6px 18px -6px ${def.theme.glowColor}`,
                    }}
                    className="rounded-2xl border p-2.5 flex items-center justify-between gap-2.5"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        style={{
                          backgroundColor: def.theme.pillBg,
                          borderColor: def.theme.pillBorder,
                          boxShadow: `0 0 12px ${def.theme.glowColor}`,
                        }}
                        className="w-12 h-12 rounded-2xl border flex items-center justify-center shrink-0"
                      >
                        <BadgeIcon badgeId={def.id} size="md" />
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`text-[9px] font-extrabold px-1.5 py-0.2 rounded-full border shrink-0 ${rarity.pillClass}`}
                          >
                            {rarity.label}
                          </span>
                          <span className="text-xs font-black text-slate-50 truncate">
                            {def.name}
                          </span>
                        </div>
                        <p className="text-[10px] text-slate-300 truncate mt-0.5">
                          {def.description}
                        </p>
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={isEquipped || equippingBadgeId === def.id}
                      onClick={() => void handleQuickEquipBadge(def.id)}
                      className={`min-h-[34px] px-2.5 py-1 rounded-xl text-[10.5px] font-extrabold border shrink-0 active:scale-95 disabled:opacity-75 touch-manipulation transition inline-flex items-center gap-1 ${
                        isEquipped
                          ? 'bg-emerald-500/20 border-emerald-400/60 text-emerald-200'
                          : 'bg-amber-400 hover:bg-amber-300 border-amber-300 text-slate-950'
                      }`}
                    >
                      {isEquipped ? (
                        <>
                          <Check className="w-3 h-3" />
                          <span>장착 완료</span>
                        </>
                      ) : (
                        <span>{equippingBadgeId === def.id ? '...' : '바로 장착하기'}</span>
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Online Modes (Ranked & Friendly): AI God's Eye Replay Entry Card */}
        {isOnlineMode && me && !me.is_bot && (
          <div className="rounded-3xl bg-gradient-to-br from-indigo-950/85 via-slate-900 to-cyan-950/65 border border-cyan-400/50 p-3.5 shadow-xl shadow-indigo-950/50 space-y-2">
            <button
              type="button"
              disabled={godEyeEntryState.disabled || isOpeningGodEye}
              onClick={() => void handleOpenGodEyeFromResult()}
              className={`w-full min-h-[48px] px-3.5 py-2.5 rounded-2xl font-black text-sm flex items-center justify-center gap-2 transition active:scale-[0.99] touch-manipulation ${
                godEyeEntryState.disabled
                  ? 'bg-slate-800/90 border border-slate-700 text-slate-500 cursor-not-allowed'
                  : godEyeEntryState.statusKind === 'exhausted'
                    ? 'bg-slate-900 border border-slate-700 text-slate-300 hover:border-amber-400/50'
                    : 'bg-gradient-to-r from-indigo-500 via-cyan-400 to-emerald-400 hover:from-indigo-400 hover:via-cyan-300 hover:to-emerald-300 text-slate-950 shadow-lg shadow-cyan-950/60'
              }`}
            >
              {isOpeningGodEye ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                  <span>명장면 불러오는 중...</span>
                </>
              ) : godEyeEntryState.statusKind === 'unlocked' ? (
                <>
                  <Volume2 className="w-4 h-4 shrink-0" />
                  <span>AI 신의 시선 다시 보기 (무료)</span>
                </>
              ) : (
                <>
                  <Volume2 className="w-4 h-4 shrink-0" />
                  <span>AI 신의 시선으로 명장면 복기하기</span>
                </>
              )}
            </button>

            <div className="flex items-center justify-between gap-2 px-1 text-[11px]">
              <span
                className={`font-extrabold ${
                  godEyeEntryState.statusKind === 'unlocked'
                    ? 'text-emerald-300'
                    : godEyeEntryState.statusKind === 'daily_free'
                      ? 'text-cyan-200'
                      : godEyeEntryState.statusKind === 'ticket'
                        ? 'text-amber-200'
                        : 'text-slate-400'
                }`}
              >
                {godEyeEntryState.badgeLabel}
              </span>
              {!godEyeEntryState.disabled && godEyeEntryState.statusKind === 'daily_free' && (
                <span className="text-[10px] font-semibold text-slate-400 shrink-0">
                  무료 우선 차감 · 티켓 {myTicketCount}장
                </span>
              )}
            </div>

            {godEyeToast && (
              <div className="rounded-2xl bg-amber-950/85 border border-amber-400/60 px-3 py-2 flex items-start gap-2 text-[11px] font-bold text-amber-100">
                <AlertCircle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
                <span className="leading-snug">{godEyeToast}</span>
              </div>
            )}
          </div>
        )}

        {/* Final Hand Summary (Online Mode) */}
        {isOnlineMode && lastSettlement && (
          <div className="rounded-2xl bg-slate-900/90 border border-sky-500/35 p-3 space-y-1.5 text-xs">
            <div className="font-bold text-sky-300">
              마지막 핸드 (#{lastSettlement.hand_number}) 결과
            </div>
            <div className="text-slate-200 text-[11px]">{lastSettlement.result_json.summaryText}</div>
            {lastSettlement.result_json.contenders.length > 0 && (
              <div className="space-y-1 pt-1 border-t border-slate-800">
                {lastSettlement.result_json.contenders.map((c) => {
                  const deckMode = loadDeckColorMode();
                  const cKey = c.playerId ?? c.userId;
                  return (
                    <div key={cKey} className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <div className="flex items-center gap-1 shrink-0">
                          {c.cards.map((code, idx) => (
                            <PlayingCard
                              key={`${cKey}-${idx}-${code}`}
                              code={code}
                              size="xs"
                              deckColorMode={deckMode}
                            />
                          ))}
                        </div>
                        <span className="font-semibold text-slate-200 truncate">{c.nickname}</span>
                      </div>
                      <span className="text-emerald-300 font-semibold shrink-0">{c.handName}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Full Standings List (1~6 Rank Order + Per-Player LP Delta for Ranked Games) */}
        <div className="rounded-3xl bg-slate-900/85 border border-emerald-800/50 p-3.5 space-y-2">
          <div className="flex items-center justify-between px-1">
            <span className="text-xs font-semibold text-slate-400">
              {isOfficialRanked ? '최종 순위 및 LP 정산' : '최종 순위표'}
            </span>
            {isOfficialRanked && (
              <span className="text-[10px] font-medium text-slate-500">
                테이블 평균 LP 보정 적용
              </span>
            )}
          </div>

          {ranked.map((p) => {
            const rank = p.finish_rank ?? ranked.length;
            const isShared = !isOfficialRanked && (rankCounts.get(rank) ?? 0) > 1;
            const isMe = me?.id === p.id;
            const isFirst = rank === 1;
            const hasPlayerDelta = isOfficialRanked && p.lp_delta !== null;
            const lpDisplay = hasPlayerDelta
              ? resolveRankedStandingsLpDisplay({
                  isMe,
                  lpDelta: p.lp_delta!,
                  lpAfter: p.lp_after,
                  lpShieldApplied: p.lp_shield_applied,
                })
              : null;

            return (
              <div
                key={p.id}
                className={`flex items-center justify-between gap-2 px-3 py-2.5 rounded-2xl border ${
                  isOfficialRanked ? 'min-h-[3.5rem]' : ''
                } ${
                  isFirst
                    ? 'bg-gradient-to-r from-amber-500/20 to-emerald-950/60 border-amber-400/60'
                    : isMe
                      ? 'bg-emerald-950/45 border-emerald-700/50'
                      : 'bg-slate-950/70 border-slate-800/80'
                }`}
              >
                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                  <span
                    className={`min-w-[2.9rem] text-center px-1.5 py-1 rounded-xl text-[11px] font-extrabold shrink-0 ${
                      isFirst
                        ? 'bg-amber-400 text-slate-950'
                        : rank === 2
                          ? 'bg-slate-300 text-slate-950'
                          : rank === 3
                            ? 'bg-amber-700/80 text-amber-100'
                            : 'bg-slate-800 text-slate-300'
                    }`}
                  >
                    {isShared ? `공동 ${rank}위` : `${rank}위`}
                  </span>

                  <div className="min-w-0">
                    <div className="flex items-center gap-1">
                      {isOfficialRanked && (
                        <TierEmblem lp={p.lp_after ?? p.lp_before ?? p.bot_lp ?? 1000} size="xs" />
                      )}
                      <span className="font-bold text-xs sm:text-sm text-slate-100 truncate">
                        {p.nickname}
                      </span>
                      {!isOfficialRanked && p.is_bot && (
                        <span className="text-[9px] font-extrabold px-1 py-0.5 rounded bg-sky-500/20 border border-sky-400/45 text-sky-200 shrink-0">
                          AI
                        </span>
                      )}
                      {isFirst && <Crown className="w-3.5 h-3.5 text-amber-300 shrink-0" />}
                      {isMe && (
                        <span className="text-[9px] font-bold px-1 py-0.5 rounded bg-emerald-500/20 text-emerald-300 shrink-0">
                          나
                        </span>
                      )}
                    </div>
                    {!isFirst && (
                      <div className="text-[10px] text-slate-400 truncate">
                        {isOnlineMode && p.chips > 0 && p.has_left
                          ? '상대 이탈 기권'
                          : isOnlineMode && p.chips > 0 && p.is_sitting_out
                            ? '자리비움 기권'
                            : `탈락 직전 칩 ${p.hand_start_chips.toLocaleString()}`}
                      </div>
                    )}
                  </div>
                </div>

                {/* Right Column: Official Ranked LP (Me: total + delta / Others: delta only) OR Friendly Chip Count */}
                {lpDisplay ? (
                  <div className="flex flex-col items-end justify-center shrink-0 min-w-[5.5rem] sm:min-w-[6.75rem] text-right tabular-nums">
                    {lpDisplay.showShieldBadge ? (
                      <span className="inline-flex items-center justify-center gap-0.5 px-2 py-0.5 rounded-lg text-[10.5px] font-extrabold border whitespace-nowrap bg-teal-500/15 border-teal-400/55 text-teal-200">
                        <ShieldCheck className="w-3 h-3 shrink-0" />
                        <span>{lpDisplay.deltaLabel}</span>
                      </span>
                    ) : (
                      <span
                        className={`inline-flex items-center justify-center min-w-[4.5rem] sm:min-w-[4.75rem] px-2 py-0.5 rounded-lg text-[11px] font-mono font-extrabold border whitespace-nowrap tabular-nums ${
                          lpDisplay.deltaTone === 'positive'
                            ? 'bg-emerald-500/15 border-emerald-400/50 text-emerald-300'
                            : lpDisplay.deltaTone === 'negative'
                              ? 'bg-rose-500/10 border-rose-500/35 text-rose-300'
                              : 'bg-slate-800/85 border-slate-600/60 text-slate-300'
                        }`}
                      >
                        {lpDisplay.deltaLabel}
                      </span>
                    )}
                    {lpDisplay.totalLpLabel !== null && (
                      <div className="text-[10px] font-mono font-semibold text-slate-300 mt-0.5 whitespace-nowrap tabular-nums">
                        {lpDisplay.totalLpLabel}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="text-right font-mono text-xs sm:text-sm font-bold text-amber-300 shrink-0">
                    {p.chips.toLocaleString()} 칩
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Friendly Online Room ONLY: Ephemeral Session Highlight Awards */}
        {isFriendlyOnline && friendlySessionAwards.length > 0 && (
          <div className="rounded-3xl bg-slate-900/90 border border-amber-400/40 p-3.5 space-y-2.5 shadow-lg shadow-black/40">
            <div className="flex items-center justify-between gap-2 px-0.5">
              <div className="flex items-center gap-1.5 text-xs font-black text-amber-300">
                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                <span>오늘 이 방의 어워즈</span>
              </div>
              <span className="text-[10px] font-semibold text-slate-400">친선전 일회성 기록</span>
            </div>

            <div
              className={`grid gap-2 ${
                friendlySessionAwards.length === 1 ? 'grid-cols-1' : 'grid-cols-2'
              }`}
            >
              {friendlySessionAwards.map((award) => {
                const st = getAwardStyle(award.awardId);
                const AwardIcon = st.icon;
                return (
                  <div
                    key={`${award.awardId}-${award.playerId}`}
                    className={`rounded-2xl border p-2.5 flex flex-col justify-between gap-1.5 ${st.cardClass}`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className={`w-6 h-6 rounded-lg border flex items-center justify-center shrink-0 ${st.badgeClass}`}
                      >
                        <AwardIcon className="w-3.5 h-3.5" />
                      </span>
                      <span className={`text-[11px] font-black truncate ${st.titleClass}`}>
                        {award.title}
                      </span>
                    </div>

                    <div className="min-w-0">
                      <div className="flex items-center gap-1 min-w-0">
                        <span className="text-xs sm:text-sm font-black text-slate-50 truncate">
                          {award.nickname}
                        </span>
                        {award.isBot && (
                          <span className="text-[8.5px] font-extrabold px-1 rounded bg-sky-500/20 border border-sky-400/45 text-sky-200 shrink-0">
                            AI
                          </span>
                        )}
                      </div>
                      <p className="text-[10px] text-slate-300 truncate mt-0.5">{award.detail}</p>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Pinned Bottom Action Buttons (Always above Safe-Zone pb-16) */}
      <div className="shrink-0 pt-2.5 space-y-2">
        {/* Official Ranked Guest ONLY: Non-intrusive 1-line Social Save Prompt */}
        {isOfficialRanked && isGuest && onOpenAccountLink && (
          <div className="rounded-2xl bg-gradient-to-r from-amber-950/75 via-slate-900 to-emerald-950/70 border border-amber-400/50 px-3 py-2 flex items-center justify-between gap-2 shadow-md shadow-black/40">
            <div className="flex items-center gap-1.5 min-w-0">
              <Link2 className="w-3.5 h-3.5 text-amber-300 shrink-0" />
              <span className="text-[11px] font-bold text-amber-100 leading-snug">
                방금 쌓은 LP와 훈장, 3초 만에 저장하고 #태그도 없애보세요.
              </span>
            </div>
            <button
              type="button"
              onClick={onOpenAccountLink}
              className="min-h-[32px] px-2.5 py-1 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 text-[10.5px] font-black whitespace-nowrap active:scale-95 touch-manipulation transition shrink-0"
            >
              기록 저장하기
            </button>
          </div>
        )}

        {error && (
          <div className="rounded-xl bg-rose-950/75 border border-rose-500/45 px-3 py-2 text-xs text-rose-200">
            {error}
          </div>
        )}

        {isFriendlyOnline ? (
          <>
            {/* Friendly Online Room ONLY: KakaoTalk / SNS Share Card Generator */}
            <button
              type="button"
              onClick={() => setIsShareCardOpen(true)}
              className="w-full min-h-[46px] py-2.5 rounded-2xl font-black text-sm flex items-center justify-center gap-2 bg-gradient-to-r from-amber-500 via-amber-400 to-emerald-400 hover:from-amber-400 hover:to-emerald-300 text-slate-950 shadow-lg shadow-amber-950/50 active:scale-[0.99] touch-manipulation transition"
            >
              <Share2 className="w-4 h-4 shrink-0" />
              <span>단톡방 공유 카드 만들기</span>
            </button>

            {/* Friendly Online Room ONLY: Return to Same Waiting Lobby vs Exit to Main Lobby */}
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void onReturnToWaitingRoom()}
                className="min-h-[48px] px-3 py-3 rounded-2xl font-extrabold text-xs sm:text-sm flex items-center justify-center gap-1.5 bg-gradient-to-r from-emerald-600 to-emerald-500 hover:from-emerald-500 hover:to-emerald-400 text-white shadow-lg shadow-emerald-950/60 active:scale-[0.99] disabled:opacity-50 touch-manipulation transition"
              >
                <Users className="w-4 h-4 shrink-0" />
                <span>{isBusy ? '이동 중...' : '대기실로 돌아가기'}</span>
              </button>

              <button
                type="button"
                disabled={isBusy}
                onClick={onLeaveRoom}
                className="min-h-[48px] px-3 py-3 rounded-2xl font-bold text-xs sm:text-sm flex items-center justify-center gap-1.5 bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 active:scale-[0.99] disabled:opacity-50 touch-manipulation transition"
              >
                <LogOut className="w-4 h-4 shrink-0" />
                <span>로비로 나가기</span>
              </button>
            </div>
          </>
        ) : (
          <>
            {/* Offline Chip Board: Preserve Phase 1 Host Restart Flow */}
            {isHost && !room.is_ranked && (
              <button
                type="button"
                disabled={isBusy}
                onClick={onRestartGame}
                className="w-full min-h-[48px] py-3 rounded-2xl font-extrabold text-sm flex items-center justify-center gap-2 bg-gradient-to-r from-emerald-600 to-emerald-500 text-white shadow-lg shadow-emerald-950/60 active:scale-[0.99] disabled:opacity-50 touch-manipulation transition"
              >
                <RotateCcw className="w-4 h-4" />
                {isBusy ? '새 게임 준비 중...' : '같은 멤버로 새 게임 시작'}
              </button>
            )}

            {/* Official Ranked & Offline Chip Board: Return to Main Lobby */}
            <button
              type="button"
              onClick={onLeaveRoom}
              className="w-full min-h-[48px] py-3 rounded-2xl font-bold text-sm flex items-center justify-center gap-2 bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 active:scale-[0.99] touch-manipulation transition"
            >
              <LogOut className="w-4 h-4" />
              로비로 돌아가기
            </button>
          </>
        )}
      </div>

      {/* Friendly Online Room ONLY: Pure HTML5 Canvas Share Card Modal */}
      {isFriendlyOnline && (
        <FriendlyShareCardModal
          isOpen={isShareCardOpen}
          room={room}
          rankedPlayers={ranked}
          awards={friendlySessionAwards}
          onClose={() => setIsShareCardOpen(false)}
        />
      )}

      {/* Online Ranked & Friendly: Interactive AI God's Eye Report & Card Peeling Modal */}
      {isOnlineMode && (
        <GodEyeReportModal
          key={room.id}
          isOpen={isGodEyeModalOpen}
          roomId={room.id}
          initialResponse={godEyeReportResponse}
          audioElement={godEyeAudioRef.current}
          myUserId={me?.user_id ?? myProfile?.user_id ?? null}
          mySeat={me?.seat_index ?? null}
          myNickname={me?.nickname ?? myProfile?.nickname ?? null}
          onClose={() => setIsGodEyeModalOpen(false)}
          onQuotaUpdated={(patch) => {
            setGodEyeQuota((prev) => ({
              daily_free_limit: patch.daily_free_limit ?? prev?.daily_free_limit ?? 2,
              daily_free_used: patch.daily_free_used ?? prev?.daily_free_used ?? 0,
              daily_free_remaining: patch.daily_free_remaining ?? prev?.daily_free_remaining ?? 0,
              stored_tickets: patch.stored_tickets ?? prev?.stored_tickets ?? myTicketCount,
              next_reset_at: patch.next_reset_at ?? prev?.next_reset_at ?? '',
            }));
          }}
          onReportStatusChanged={() => {
            setGodEyeRoomUnlocked(true);
            setGodEyeCanOpen(true);
          }}
        />
      )}
    </div>
  );
}
