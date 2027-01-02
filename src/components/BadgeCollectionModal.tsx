import { useEffect, useState } from 'react';
import {
  Award,
  Calendar,
  Check,
  Crown,
  Eye,
  HelpCircle,
  Link2,
  Lock,
  LogOut,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import {
  type BadgeRarity,
  formatBadgeCollectionCount,
  formatRankedStandingLabel,
  formatUnlockedDate,
  getBadgeDisplayProgressValue,
  getTierFromLp,
  isWeeklyBadgeActive,
  OFFICIAL_BADGES,
  RARITY_META,
} from '../constants/badges';
import type {
  AuthAccountState,
  MyRankedStanding,
  PlayerProfile,
  UserBadge,
  UserBadgeProgress,
} from '../types/game';
import { formatProviderLabel } from '../utils/authHelper';
import { BadgeIcon } from './BadgeIcon';
import { TierEmblem } from './TierEmblem';
import { TierGuideModal, TierProgressBar } from './TierGuideModal';

interface BadgeCollectionModalProps {
  isOpen: boolean;
  authState?: AuthAccountState;
  myProfile: PlayerProfile | null;
  myBadges: UserBadge[];
  myBadgeProgress: UserBadgeProgress[];
  myRankedStanding?: MyRankedStanding | null;
  serverClockOffsetMs: number;
  onEquipBadge: (badgeId: string | null) => Promise<{ ok: boolean; error?: string }>;
  onOpenAccountLink?: () => void;
  onSignOut?: () => Promise<void>;
  onClose: () => void;
}

type RarityFilter = 'all' | BadgeRarity;

export function BadgeCollectionModal({
  isOpen,
  authState,
  myProfile,
  myBadges,
  myBadgeProgress,
  myRankedStanding = null,
  serverClockOffsetMs,
  onEquipBadge,
  onOpenAccountLink,
  onSignOut,
  onClose,
}: BadgeCollectionModalProps) {
  const [filter, setFilter] = useState<RarityFilter>('all');
  const [busyBadgeId, setBusyBadgeId] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [isTierGuideOpen, setIsTierGuideOpen] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setFeedbackError(null);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || isTierGuideOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isTierGuideOpen, onClose]);

  if (!isOpen) return null;

  const nowMs = Date.now() + serverClockOffsetMs;
  const badgeMap = new Map<string, UserBadge>(myBadges.map((b) => [b.badge_id, b]));
  const ownedBadgeIds = new Set<string>(badgeMap.keys());
  const progressMap = new Map<string, number>(
    myBadgeProgress.map((p) => [p.badge_id, p.current_value]),
  );

  const myLp = myProfile?.lp ?? 1000;
  const tier = getTierFromLp(myLp);
  const tickets = myProfile?.god_eye_tickets ?? 0;
  const equippedId = myProfile?.equipped_badge_id ?? null;
  const standingDisplay = formatRankedStandingLabel(myRankedStanding);

  const unlockedCount = OFFICIAL_BADGES.filter((def) => {
    const owned = badgeMap.get(def.id);
    if (!owned) return false;
    if (def.id === 'weekly_top_100') return isWeeklyBadgeActive(owned.metadata, nowMs);
    return true;
  }).length;

  const filteredBadges =
    filter === 'all' ? OFFICIAL_BADGES : OFFICIAL_BADGES.filter((b) => b.rarity === filter);

  const handleToggleEquip = async (badgeId: string) => {
    if (!myProfile) {
      setFeedbackError('닉네임을 설정하고 랭크전을 플레이하면 훈장을 장착할 수 있습니다.');
      return;
    }
    setFeedbackError(null);
    setBusyBadgeId(badgeId);
    try {
      const nextTarget = equippedId === badgeId ? null : badgeId;
      const res = await onEquipBadge(nextTarget);
      if (!res.ok && res.error) {
        setFeedbackError(res.error);
      }
    } finally {
      setBusyBadgeId(null);
    }
  };

  const getProgressValue = (badgeId: string): number =>
    getBadgeDisplayProgressValue(badgeId, {
      ownedBadgeIds,
      progressMap,
      profile: myProfile,
    });

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[#020a0d]/82 backdrop-blur-sm sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="badge-collection-modal-title"
    >
      <div
        className="w-full max-w-md md:max-w-2xl h-[92dvh] sm:h-auto sm:max-h-[86dvh] rounded-t-2xl sm:rounded-2xl arena-elevated shadow-[0_24px_64px_rgba(0,0,0,0.75)] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Fixed Header: My Exact LP + TierEmblem + AI God-Eye Tickets */}
        <div className="shrink-0 px-4 pt-4 pb-3 border-b border-white/10 bg-[#061317]/65 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <button
                type="button"
                onClick={() => setIsTierGuideOpen(true)}
                title="트럼프 티어 LP 기준표 보기"
                className="relative group focus:outline-none active:scale-95 touch-manipulation shrink-0"
              >
                <TierEmblem lp={myLp} size="md" />
                <span className="absolute -bottom-1 -right-1 w-4 h-4 rounded-md bg-[#061317] border border-[#D4B982]/55 text-[#D4B982] flex items-center justify-center shadow">
                  <HelpCircle className="w-2.5 h-2.5" />
                </span>
              </button>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <h2
                    id="badge-collection-modal-title"
                    className="text-sm sm:text-base font-extrabold text-slate-50 truncate"
                  >
                    공식 훈장 도감
                  </h2>
                  <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded-md bg-emerald-500/14 border border-emerald-400/30 text-emerald-300 shrink-0">
                    {unlockedCount} / 18
                  </span>
                </div>
                <div className="text-[11px] text-slate-300 mt-0.5 flex items-center gap-1.5 flex-wrap">
                  <span className="font-bold text-[#D4B982] font-mono">
                    {myLp.toLocaleString()} LP
                  </span>
                  <span className="text-slate-600">·</span>
                  <span>{tier.title}</span>
                  <button
                    type="button"
                    onClick={() => setIsTierGuideOpen(true)}
                    className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-md bg-white/[0.06] hover:bg-white/[0.11] border border-white/10 text-[9.5px] font-bold text-slate-200 active:scale-95 touch-manipulation transition"
                  >
                    <HelpCircle className="w-2.5 h-2.5 text-[#D4B982]" />
                    <span>티어표</span>
                  </button>
                </div>
                <div className="mt-1">
                  {standingDisplay.isRanked ? (
                    <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-emerald-500/12 border border-emerald-400/30 text-[10px] font-bold text-emerald-200">
                      {standingDisplay.text}
                    </span>
                  ) : (
                    <span className="text-[10px] text-slate-400">{standingDisplay.text}</span>
                  )}
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="닫기"
              className="w-8 h-8 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 hover:text-white flex items-center justify-center active:scale-95 touch-manipulation transition shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Next-Tier LP Promotion Gauge */}
          <TierProgressBar lp={myLp} />

          {/* Account Link Status Strip */}
          {authState && (
            authState.isGuest ? (
              onOpenAccountLink && (
                <button
                  type="button"
                  onClick={onOpenAccountLink}
                  className="w-full min-h-[34px] px-3 py-1.5 rounded-xl bg-emerald-500/12 hover:bg-emerald-500/18 border border-emerald-400/30 text-[11px] font-bold text-emerald-200 flex items-center justify-center gap-1.5 active:scale-[0.99] touch-manipulation transition"
                >
                  <Link2 className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
                  <span>임시 게스트 · 연동하고 #태그 없애기</span>
                </button>
              )
            ) : (
              <div className="flex items-center justify-between gap-2 rounded-xl arena-inset px-3 py-1.5">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-emerald-200">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span>고정 멤버 · {formatProviderLabel(authState.linkedProvider)}</span>
                </span>
                {onSignOut && (
                  <button
                    type="button"
                    onClick={() => {
                      if (window.confirm('로그아웃하시겠습니까?')) {
                        void onSignOut();
                      }
                    }}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.11] border border-white/10 text-[10px] font-bold text-slate-300 touch-manipulation transition"
                  >
                    <LogOut className="w-3 h-3" />
                    <span>로그아웃</span>
                  </button>
                )}
              </div>
            )
          )}

          {/* AI God-Eye Accumulated Ticket Bar */}
          <div className="rounded-xl arena-inset px-3 py-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-7 h-7 rounded-lg bg-[#D4B982]/14 border border-[#D4B982]/35 flex items-center justify-center shrink-0">
                <Eye className="w-3.5 h-3.5 text-[#D4B982]" />
              </span>
              <div className="min-w-0">
                <div className="text-xs font-bold text-slate-100 truncate">
                  AI 신의 시선 보유 티켓:{' '}
                  <span className="text-[#D4B982] font-mono font-extrabold">{tickets}장</span>
                </div>
                <div className="text-[10px] text-slate-400 truncate">
                  랭크전 일일 첫 1위 시 +1장
                </div>
              </div>
            </div>
            <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded-md bg-white/[0.05] border border-white/10 text-slate-200 shrink-0">
              {tickets}/10
            </span>
          </div>

          {/* Rarity Filter Tabs */}
          <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar">
            {(
              [
                { key: 'all', label: '전체 (18)' },
                { key: 'legendary', label: '전설 (2)' },
                { key: 'epic', label: '영웅 (7)' },
                { key: 'rare', label: '희귀 (5)' },
                { key: 'common', label: '일반 (4)' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.key}
                type="button"
                onClick={() => setFilter(tab.key)}
                className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold whitespace-nowrap border touch-manipulation transition ${
                  filter === tab.key
                    ? 'bg-emerald-500/18 border-emerald-400/45 text-emerald-100'
                    : 'bg-white/[0.04] border-white/10 text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {feedbackError && (
            <div className="rounded-xl bg-rose-950/65 border border-rose-500/35 px-3 py-2 text-xs text-rose-200">
              {feedbackError}
            </div>
          )}
        </div>

        {/* Scrollable 18-Badge Grid: Mobile 2-col / PC 3-col (Safe-Zone Preserved) */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 pt-3 pb-[var(--safe-bottom-netlify)] sm:pb-5 space-y-3">
          <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
            {filteredBadges.map((def) => {
              const owned = badgeMap.get(def.id);
              const rarity = RARITY_META[def.rarity];
              const isWeekly = def.id === 'weekly_top_100';
              const isLegendary = def.rarity === 'legendary';
              const weeklyActive =
                isWeekly && owned ? isWeeklyBadgeActive(owned.metadata, nowMs) : false;
              const hasWeeklyHistory = Boolean(
                isWeekly && owned && (owned.metadata?.best_rank || owned.metadata?.total_weeks),
              );
              const isEquippable = isWeekly ? weeklyActive : Boolean(owned);
              const isEquipped = isEquippable && equippedId === def.id;

              const currentVal = getProgressValue(def.id);
              const clampedVal = Math.min(def.target, currentVal);
              const progressPct = Math.min(
                100,
                Math.round((clampedVal / Math.max(1, def.target)) * 100),
              );

              const fallbackCount =
                def.id === 'win_streak_3'
                  ? myProfile?.best_win_streak
                  : def.id === 'games_20'
                    ? myProfile?.games_played
                    : progressMap.get(def.id);

              const unlockedCountChip = owned
                ? formatBadgeCollectionCount(def.id, owned.metadata, fallbackCount)
                : '';

              // Restrained Mind Sports palette ONLY: Champagne Gold (Legendary/Equipped) & Emerald (Achieved)
              const useGoldHighlight = isEquippable && (isLegendary || isEquipped);
              const cardSurfaceClass = isEquippable
                ? useGoldHighlight
                  ? 'bg-[#122a2f]/95 border-[#D4B982]/45 shadow-[0_10px_24px_-14px_rgba(212,185,130,0.35)]'
                  : 'bg-[#0e262c]/90 border-emerald-400/35 shadow-[0_10px_24px_-14px_rgba(16,185,129,0.28)]'
                : 'bg-[#061317]/75 border-white/[0.08]';

              const rarityTagClass = isEquippable
                ? isLegendary
                  ? 'bg-[#D4B982]/16 border-[#D4B982]/40 text-[#D4B982]'
                  : 'bg-emerald-500/14 border-emerald-400/35 text-emerald-200'
                : 'bg-white/[0.04] border-white/10 text-slate-400';

              const iconBoxClass = isEquippable
                ? useGoldHighlight
                  ? 'bg-[#D4B982]/10 border-[#D4B982]/35'
                  : 'bg-emerald-500/10 border-emerald-400/30'
                : 'bg-[#081a20] border-white/[0.08]';

              return (
                <div
                  key={def.id}
                  className={`rounded-xl border p-2.5 flex flex-col justify-between gap-2 transition ${
                    isWeekly ? 'col-span-2 md:col-span-3' : ''
                  } ${cardSurfaceClass}`}
                >
                  {isWeekly ? (
                    <div className="flex items-center gap-3">
                      <div
                        className={`relative w-16 h-16 rounded-xl border flex items-center justify-center shrink-0 ${iconBoxClass}`}
                      >
                        <BadgeIcon badgeId={def.id} size="lg" locked={!isEquippable} />
                        {!isEquippable && (
                          <span
                            aria-hidden="true"
                            className="absolute -bottom-1 -right-1 w-4 h-4 rounded-md bg-[#061317] border border-white/15 text-slate-400 flex items-center justify-center"
                          >
                            <Lock className="w-2.5 h-2.5" />
                          </span>
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span
                            className={`text-[9px] font-extrabold px-1.5 py-0.5 rounded-md border shrink-0 ${rarityTagClass}`}
                          >
                            {rarity.label}
                          </span>
                          <h3
                            className={`text-sm font-black leading-tight ${
                              isEquippable ? 'text-slate-50' : 'text-slate-300'
                            }`}
                          >
                            {def.name}
                          </h3>
                        </div>
                        <p className="text-[10.5px] text-slate-400 mt-1 leading-snug">
                          {def.description}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-1">
                        <span
                          className={`text-[9px] font-extrabold px-1.5 py-0.5 rounded-md border shrink-0 ${rarityTagClass}`}
                        >
                          {rarity.label}
                        </span>

                        {isEquippable && owned && def.displayMode !== 'milestone' ? (
                          <span
                            className={`text-[9.5px] font-mono font-bold px-1.5 py-0.5 rounded-md border shrink-0 ${
                              useGoldHighlight
                                ? 'bg-[#D4B982]/14 border-[#D4B982]/35 text-[#D4B982]'
                                : 'bg-emerald-500/12 border-emerald-400/30 text-emerald-200'
                            }`}
                          >
                            {unlockedCountChip}
                          </span>
                        ) : !isEquippable ? (
                          <span className="inline-flex items-center gap-0.5 text-[9px] font-bold text-slate-500 shrink-0">
                            <Lock className="w-2.5 h-2.5" />
                            <span>미획득</span>
                          </span>
                        ) : null}
                      </div>

                      <div className="flex justify-center py-0.5">
                        <div
                          className={`relative w-16 h-16 rounded-xl border flex items-center justify-center transition ${iconBoxClass}`}
                        >
                          <BadgeIcon badgeId={def.id} size="lg" locked={!isEquippable} />
                        </div>
                      </div>

                      <div className="text-center">
                        <h3
                          className={`text-xs sm:text-[13px] font-extrabold leading-tight ${
                            isEquippable ? 'text-slate-50' : 'text-slate-300'
                          }`}
                        >
                          {def.name}
                        </h3>
                        <p className="text-[10px] text-slate-400 mt-1 leading-snug text-left">
                          {def.description}
                        </p>
                      </div>
                    </div>
                  )}

                  {/* Bottom: Weekly Special / Unlocked Record + Equip CTA / Locked Progress Bar */}
                  {isWeekly ? (
                    <div className="space-y-1.5 pt-1.5 border-t border-white/10">
                      {weeklyActive && owned?.metadata && (
                        <div className="rounded-lg arena-inset border-[#D4B982]/35 px-2.5 py-2 flex items-center justify-between gap-2 text-[11px]">
                          <span className="inline-flex items-center gap-1.5 font-extrabold text-[#D4B982] min-w-0">
                            <Crown className="w-3.5 h-3.5 shrink-0" />
                            <span className="truncate">
                              {owned.metadata.week_label_full} Top 100
                              {owned.metadata.rank ? ` (${owned.metadata.rank}위)` : ''}
                            </span>
                          </span>
                          {owned.metadata.expires_at && (
                            <span className="text-[10px] text-slate-400 font-mono shrink-0">
                              ~{formatUnlockedDate(owned.metadata.expires_at)}
                            </span>
                          )}
                        </div>
                      )}

                      {hasWeeklyHistory && owned?.metadata && (
                        <div className="rounded-lg arena-inset px-2.5 py-1.5 flex items-center gap-1.5 text-[10.5px] font-bold text-[#D4B982]/90">
                          <Sparkles className="w-3.5 h-3.5 shrink-0" />
                          <span>
                            역대 최고: {owned.metadata.best_week_label ?? '-'}{' '}
                            {owned.metadata.best_rank ? `${owned.metadata.best_rank}위` : ''} · 총{' '}
                            {owned.metadata.total_weeks ?? 1}회 입상
                          </span>
                        </div>
                      )}

                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        {!weeklyActive ? (
                          <span className="text-[10px] text-slate-400">
                            {hasWeeklyHistory
                              ? '기간 만료 · 다음 주간 결산 Top 100 재진입 시 재활성화'
                              : `현재 조건: 랭크전 ${Math.min(myProfile?.games_played ?? 0, 10)}/10판 · 1,100 LP 이상`}
                          </span>
                        ) : (
                          <span className="text-[10px] text-emerald-300/90 font-semibold">
                            7일간 테이블·리더보드에 장착 가능
                          </span>
                        )}

                        {isEquippable && (
                          <button
                            type="button"
                            disabled={busyBadgeId === def.id}
                            onClick={() => void handleToggleEquip(def.id)}
                            className={`min-h-[34px] px-3 py-1 rounded-lg text-[11px] font-extrabold border shrink-0 active:scale-95 disabled:opacity-50 touch-manipulation transition inline-flex items-center gap-1 ${
                              isEquipped
                                ? 'bg-emerald-500/18 border-emerald-400/50 text-emerald-200 hover:bg-rose-950/60 hover:border-rose-400/45 hover:text-rose-200'
                                : 'arena-cta-emerald'
                            }`}
                          >
                            {isEquipped ? (
                              <>
                                <Check className="w-3 h-3" />
                                <span>장착 중 · 해제</span>
                              </>
                            ) : (
                              <span>{busyBadgeId === def.id ? '...' : '장착하기'}</span>
                            )}
                          </button>
                        )}
                      </div>
                    </div>
                  ) : isEquippable && owned ? (
                    <div className="space-y-1.5 pt-1.5 border-t border-white/10">
                      <div className="flex items-center justify-between gap-1 text-[9.5px] text-slate-300">
                        <span className="inline-flex items-center gap-0.5 truncate">
                          <Calendar className="w-2.5 h-2.5 text-slate-400 shrink-0" />
                          <span className="truncate">{formatUnlockedDate(owned.unlocked_at)}</span>
                        </span>
                        {def.displayMode === 'milestone' && (
                          <span
                            className={`font-bold shrink-0 ${
                              useGoldHighlight ? 'text-[#D4B982]' : 'text-emerald-300'
                            }`}
                          >
                            달성 완료
                          </span>
                        )}
                      </div>

                      <button
                        type="button"
                        disabled={busyBadgeId === def.id}
                        onClick={() => void handleToggleEquip(def.id)}
                        className={`w-full min-h-[32px] px-2 py-1 rounded-lg text-[10.5px] font-extrabold border active:scale-95 disabled:opacity-50 touch-manipulation transition inline-flex items-center justify-center gap-1 ${
                          isEquipped
                            ? 'bg-emerald-500/18 border-emerald-400/50 text-emerald-200 hover:bg-rose-950/60 hover:border-rose-400/45 hover:text-rose-200'
                            : 'arena-cta-emerald'
                        }`}
                      >
                        {isEquipped ? (
                          <>
                            <Check className="w-3 h-3 shrink-0" />
                            <span>장착 중 · 해제</span>
                          </>
                        ) : (
                          <span>{busyBadgeId === def.id ? '...' : '장착하기'}</span>
                        )}
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-1 pt-1">
                      <div className="flex items-center justify-between text-[10px]">
                        <span className="text-slate-500 font-medium">진행도</span>
                        <span className="font-mono font-bold text-slate-300">
                          {clampedVal.toLocaleString()} / {def.target.toLocaleString()}
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-[#041014] border border-white/[0.06] overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${
                            isLegendary
                              ? 'bg-gradient-to-r from-[#9E7F40] to-[#D4B982]'
                              : 'bg-gradient-to-r from-[#0B9668] to-[#34D399]'
                          }`}
                          style={{ width: `${progressPct}%` }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="pt-1 text-center text-[10.5px] text-slate-500 flex items-center justify-center gap-1">
            <Award className="w-3.5 h-3.5 shrink-0" />
            <span>랭크전 종료 시 자동 반영</span>
          </div>
        </div>
      </div>

      {/* Trump Card Tier LP Reference Modal */}
      <TierGuideModal
        isOpen={isTierGuideOpen}
        currentLp={myLp}
        onClose={() => setIsTierGuideOpen(false)}
      />
    </div>
  );
}
